import { isBuiltin } from 'node:module';
import { parse as parseJavaScript } from 'acorn';
import { parse as parseHtml } from 'parse5';
import { ReleaseError, requireThat } from '../../kit/release-policy.mjs';

const jsPath = /\.m?js$/;
const htmlPath = /\.html?$/;
const htmlNamespace = 'http://www.w3.org/1999/xhtml';
const embeddedDocuments = new Set(['iframe', 'frame', 'object', 'embed']);
const svgAnimations = new Set(['animate', 'animateMotion', 'animateTransform', 'animateColor', 'set']);
const navigationAttributes = new Set(['href', 'action', 'formaction']);
const classicScriptTypes = new Set(['', 'text/javascript', 'application/javascript', 'text/ecmascript', 'application/ecmascript']);
const dataScriptTypes = new Set(['application/json', 'application/ld+json']);
const utf8 = new TextDecoder('utf-8', { fatal: true });
const reviewed = condition => requireThat(condition, 'unreviewed_dependency');

function decode(bytes) {
  try {
    return utf8.decode(bytes);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    throw new ReleaseError('invalid_input');
  }
}

function staticString(node) {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) return node.quasis[0].value.cooked;
  return null;
}

const restrictedIdentifier = node => node.type === 'Identifier' && (node.name === 'require' || node.name === 'process');

function checkHostProperty(owner, key, computed) {
  if (key.type === 'PrivateIdentifier') return;
  const metadata = owner?.type === 'MetaProperty' && owner.meta.name === 'import';
  const global = owner?.type === 'Identifier' && ['globalThis', 'global'].includes(owner.name);
  const commonJs = owner?.type === 'Identifier' && owner.name === 'module';
  const browser = owner?.type === 'ThisExpression' ||
    (owner?.type === 'Identifier' && (owner.name === 'window' || owner.name === 'self'));
  if (!metadata && !global && !commonJs && !browser) return;
  const name = computed || key.type === 'Literal' ? staticString(key) : key.name;
  if (browser) return reviewed(name !== 'process');
  reviewed(typeof name === 'string');
  if (metadata) return reviewed(name !== 'env');
  reviewed(name !== 'require' && (!global || name !== 'process'));
}

function walkScript(source, sourceType, edge) {
  let tree;
  try {
    tree = parseJavaScript(source, { sourceType, ecmaVersion: 'latest' });
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof RangeError)) throw error;
    throw new ReleaseError('invalid_input');
  }

  const pending = [tree];
  while (pending.length) {
    const node = pending.pop();
    switch (node.type) {
      case 'ImportDeclaration':
      case 'ExportNamedDeclaration':
      case 'ExportAllDeclaration':
        if (node.source) {
          reviewed(!node.attributes?.length);
          edge(node.source.value);
        }
        break;
      case 'ImportExpression':
        reviewed(!node.options);
        edge(staticString(node.source));
        break;
      case 'MemberExpression':
        checkHostProperty(node.object, node.property, node.computed);
        break;
      case 'VariableDeclarator':
      case 'AssignmentExpression':
      case 'AssignmentPattern': {
        const pattern = node.id ?? node.left;
        if (pattern.type === 'ObjectPattern') {
          for (const property of pattern.properties) {
            if (property.key) checkHostProperty(node.init ?? node.right, property.key, property.computed);
          }
        }
        break;
      }
    }
    for (const key in node) {
      const child = node[key];
      if (!child || typeof child !== 'object') continue;
      if (Array.isArray(child)) {
        for (const item of child) {
          if (!item?.type) continue;
          reviewed(!restrictedIdentifier(item));
          pending.push(item);
        }
      } else if (child.type) {
        // Reject host capability references, not ordinary object keys or properties.
        if (restrictedIdentifier(child)) {
          // Export specifiers declare no local binding; imports still check their local name.
          const nameOnly = child.name === 'process' && (node.type === 'ExportSpecifier' ||
            key === 'exported' || key === 'imported' || key === 'label');
          reviewed(nameOnly || (!node.computed && (key === 'property' || key === 'key')));
        }
        pending.push(child);
      }
    }
  }
}

function walkHtml(source, load, importFromInline) {
  const document = parseHtml(source, {
    // Documents without a doctype are still parsed; malformed markup is not a reviewed input.
    onParseError({ code }) { requireThat(code === 'missing-doctype'); },
  });
  const pending = [document];
  while (pending.length) {
    const node = pending.pop();
    const attr = name => node.attrs.find(item => item.name === name && !item.namespace)?.value;
    // The module graph cannot account for a second document or code in attributes.
    if (node.tagName) {
      reviewed(node.tagName !== 'base' && !embeddedDocuments.has(node.tagName));
      if (node.namespaceURI === 'http://www.w3.org/2000/svg') reviewed(!svgAnimations.has(node.tagName));
      for (const { name, value } of node.attrs) {
        reviewed(!name.startsWith('on'));
        if (navigationAttributes.has(name)) {
          reviewed(!/^[\u0000-\u0020]*javascript:/i.test(value.replace(/[\t\n\r]/g, '')));
        }
      }
      if (node.tagName === 'meta') reviewed(attr('http-equiv')?.trim().toLowerCase() !== 'refresh');
    }
    if (node.tagName === 'script') {
      reviewed(node.namespaceURI === htmlNamespace && attr('language') === undefined &&
        attr('for') === undefined && attr('event') === undefined);
      const type = (attr('type') ?? '').trim().toLowerCase();
      const src = attr('src');
      if (dataScriptTypes.has(type)) {
        reviewed(src === undefined);
      } else {
        reviewed(type === 'module' || classicScriptTypes.has(type));
        if (src !== undefined) load(src, 'script');
        else if (node.childNodes.length) {
          walkScript(node.childNodes[0].value, type === 'module' ? 'module' : 'script', importFromInline);
        }
      }
    } else if (node.tagName === 'link') {
      const rel = (attr('rel') ?? '').toLowerCase().split(/[\t\n\f\r ]+/);
      reviewed(!rel.includes('import'));
      const as = attr('as')?.toLowerCase();
      if (rel.includes('modulepreload') || (rel.includes('preload') && as === 'script')) load(attr('href'), 'script');
      if (rel.includes('stylesheet') || (rel.includes('preload') && as === 'style')) load(attr('href'), 'stylesheet');
    }
    if (node.content) pending.push(node.content); // parse5 stores template descendants separately.
    if (node.childNodes) for (const child of node.childNodes) pending.push(child);
  }
}

function resolvePath(importer, specifier) {
  const rooted = specifier.startsWith('/');
  const path = rooted ? [] : importer.split('/').slice(0, -1);
  const parts = (rooted ? specifier.slice(1) : specifier).split('/');
  // URL dot-segment removal leaves a trailing slash for a terminal "." or "..".
  reviewed(parts.at(-1) !== '.' && parts.at(-1) !== '..');
  for (const part of parts) {
    if (part === '..') {
      reviewed(path.length > 0);
      path.pop();
    } else if (part !== '.') {
      reviewed(part !== '');
      path.push(part);
    }
  }
  return path.join('/');
}

// Inputs have already been matched byte-for-byte to the approved digests. Dependency
// archives are opaque: this checks names and file edges, not runtime requests or CSS URLs.
export function checkReleaseImports(manifest, inputs) {
  const visibility = new Map(manifest.files.map(file => [file.path, file.visibility]));
  const packages = new Set(manifest.dependencies.map(dependency => dependency.name));
  for (const file of manifest.files) {
    const isScript = jsPath.test(file.path);
    if (!isScript && !(file.visibility === 'public' && htmlPath.test(file.path))) continue;
    const edge = (specifier, kind = 'import') => {
      reviewed(typeof specifier === 'string' && specifier.length > 0 &&
        !/[\s\u0000-\u001f\u007f%\\?#:]/u.test(specifier) && !specifier.startsWith('//'));
      if (kind === 'import' && !/^(?:\/|\.\.?\/)/.test(specifier)) {
        reviewed(file.visibility === 'server' && packages.has(specifier) && !isBuiltin(specifier));
        return;
      }
      const target = resolvePath(file.path, specifier);
      reviewed(visibility.get(target) === file.visibility && (kind === 'stylesheet' || jsPath.test(target)));
    };
    const source = decode(inputs.files[file.path]);
    if (isScript) walkScript(source, 'module', edge);
    else walkHtml(source, edge, edge);
  }
}
