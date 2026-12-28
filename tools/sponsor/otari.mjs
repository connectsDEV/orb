import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

const MAX_RESPONSE_BYTES = 1_048_576;
const USD = /^(0|[1-9]\d{0,31})\.\d{6}$/;
const OPAQUE = /^[a-zA-Z0-9_-]{1,128}$/;
const PROVIDER = /^[a-zA-Z0-9_-]{1,64}$/;
const MODEL = /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,159}$/;
const TEXT = /^[\x20-\x7e\t\n]*$/;

function integer(value, minimum, maximum) {
  return Number.isSafeInteger(value) && value >= minimum && value <= maximum;
}

function usd(value) {
  return typeof value === 'string' && USD.test(value)
    ? { units: String(BigInt(value.replace('.', ''))), decimalPlaces: 6 }
    : null;
}

function tokens(value) {
  return integer(value, 0, Number.MAX_SAFE_INTEGER) ? BigInt(value) : null;
}

function usageOf(usage) {
  if (!usage || typeof usage !== 'object') return null;
  let prompt = tokens(usage.prompt_tokens);
  const output = tokens(usage.completion_tokens);
  const total = tokens(usage.total_tokens);
  if (prompt === null || output === null || total === null) return null;
  const details = usage.prompt_tokens_details;
  const read = tokens(usage.cache_read_tokens ?? details?.cached_tokens);
  const write = tokens(usage.cache_write_tokens ?? details?.cache_write_tokens);
  if (usage.cache_tokens_in_prompt === false) {
    if (read === null || write === null) return null;
    prompt += read + write;
  } else if (usage.cache_tokens_in_prompt !== undefined && usage.cache_tokens_in_prompt !== true) {
    return null;
  }
  if (total !== prompt + output || (read ?? 0n) + (write ?? 0n) > prompt) return null;
  return { promptTokens: String(prompt), outputTokens: String(output),
    cacheReadTokens: read === null ? null : String(read), cacheWriteTokens: write === null ? null : String(write) };
}

function opaque(value) {
  return typeof value === 'string' && OPAQUE.test(value) ? value : null;
}

export function describeOtari({ port, origin, provider, model, servedModel,
  maximumPromptTokens, maximumOutputTokens, framingTokens, timeoutMs }) {
  if (typeof provider !== 'string' || !PROVIDER.test(provider) ||
      typeof servedModel !== 'string' || !MODEL.test(servedModel) || model !== `${provider}:${servedModel}` ||
      !integer(maximumPromptTokens, 2, 131_072) || !integer(maximumOutputTokens, 1, 32_768) ||
      !integer(framingTokens, 1, maximumPromptTokens - 1) || !integer(timeoutMs, 1, 120_000)) {
    throw new TypeError('invalid operator Otari configuration');
  }
  let endpoint;
  if (origin === undefined && integer(port, 1, 65_535)) {
    endpoint = new URL(`http://127.0.0.1:${port}`);
  } else if (port === undefined && typeof origin === 'string') {
    try { endpoint = new URL(origin); } catch { /* Do not surface a potentially sensitive URL. */ }
    if (!endpoint || endpoint.protocol !== 'https:' || endpoint.username || endpoint.password ||
        endpoint.href !== `${endpoint.origin}/`) throw new TypeError('expected a fixed HTTPS Otari origin');
  } else {
    throw new TypeError('expected a loopback port or fixed HTTPS Otari origin');
  }

  function shape(messages) {
    if (!Array.isArray(messages) || messages.length < 1 || messages.length > 2) return null;
    let bytes = framingTokens;
    const shaped = [];
    for (let i = 0; i < messages.length; i++) {
      const expectedRole = i === messages.length - 1 ? 'user' : 'system';
      const message = messages[i];
      if (message?.role !== expectedRole || typeof message.content !== 'string' || !message.content.length ||
          message.content.length > maximumPromptTokens - bytes || !TEXT.test(message.content)) return null;
      bytes += message.content.length; // The permitted text alphabet is single-byte UTF-8.
      shaped.push({ role: expectedRole, content: message.content });
    }
    return JSON.stringify({ model, messages: shaped, stream: false, max_completion_tokens: maximumOutputTokens });
  }

  return { shape, timeoutMs, maximumPromptTokens, maximumOutputTokens, endpoint,
    pin: JSON.stringify([endpoint.origin, provider, model, servedModel, maximumPromptTokens, maximumOutputTokens, framingTokens]),
    provider, servedModel };
}

export function configureOtari(options) {
  const { apiKey } = options;
  if (typeof apiKey !== 'string' || !/^[\x21-\x7e]{1,4096}$/.test(apiKey))
    throw new TypeError('invalid operator Otari credential');
  const { endpoint, ...gateway } = describeOtari(options);
  const { provider, servedModel } = gateway;
  const send = endpoint.protocol === 'https:' ? httpsRequest : httpRequest;
  endpoint.pathname = '/api/v1/chat/completions';
  const headers = { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json', accept: 'application/json' };

  async function complete(body, signal) {
    const result = { status: 'uncertain', reason: 'gateway-interrupted', requestId: null, generationId: null,
      usage: null, gatewayCost: null, providerCost: null };
    if (signal.aborted) return result;
    // One HTTP POST: no retrying agent, redirection, auto-follow, or caller-controlled headers.
    return new Promise(resolve => {
      const req = send(endpoint, { method: 'POST', agent: false, signal,
        headers: { ...headers, 'content-length': Buffer.byteLength(body) } }, res => {
        result.requestId = opaque(res.headers['otari-request-id']);
        if (res.statusCode !== 200) {
          res.destroy();
          resolve({ ...result, status: 'failed', reason: 'gateway-refused' });
          return;
        }
        if (res.headers['otari-provider'] !== provider || res.headers['otari-model'] !== servedModel ||
            res.headers['otari-attempt-count'] !== '1' || res.headers['otari-fallback'] !== 'false' ||
            res.headers['otari-deployment-paid'] !== 'true') {
          res.destroy();
          resolve({ ...result, reason: 'route-mismatch' });
          return;
        }
        let length = 0;
        const chunks = [];
        res.on('error', () => resolve(result));
        res.on('data', chunk => {
          length += chunk.length;
          if (length > MAX_RESPONSE_BYTES) {
            res.destroy();
            resolve({ ...result, reason: 'oversize-response' });
          } else chunks.push(chunk);
        });
        res.on('end', () => {
          let completion;
          try { completion = JSON.parse(Buffer.concat(chunks, length)); } catch {
            resolve({ ...result, status: 'unmeasurable', reason: 'invalid-response' });
            return;
          }
          result.generationId = opaque(completion?.id);
          const usage = completion?.usage;
          result.gatewayCost = usd(usage?.cost_usd);
          // Otari's reported provenance means its inline cost uses the provider's reported charge.
          if (usage?.pricing_source === 'reported' && usage.tool_cost_usd === '0.000000') {
            result.providerCost = result.gatewayCost;
          }
          if (completion?.object !== 'chat.completion' || !result.requestId || !result.generationId) {
            resolve({ ...result, status: 'unmeasurable', reason: 'missing-completion-identity' });
            return;
          }
          const choice = completion.choices?.[0];
          if (!Array.isArray(completion.choices) || completion.choices.length !== 1 || choice?.index !== 0 ||
              choice.finish_reason !== 'stop' || choice.message?.role !== 'assistant' ||
              (choice.message.tool_calls != null && (!Array.isArray(choice.message.tool_calls) || choice.message.tool_calls.length)) ||
              choice.message.function_call != null || choice.message.refusal ||
              typeof choice.message.content !== 'string' ||
              (usage?.tool_cost_usd !== undefined && usage.tool_cost_usd !== '0.000000') ||
              (usage?.provider_web_searches !== undefined && usage.provider_web_searches !== 0) ||
              (usage?.provider_code_executions !== undefined && usage.provider_code_executions !== 0)) {
            resolve({ ...result, status: 'failed', reason: 'ineligible-completion' });
            return;
          }
          result.usage = usageOf(usage);
          if (!result.usage) {
            resolve({ ...result, status: 'unmeasurable', reason: 'missing-or-invalid-usage' });
            return;
          }
          resolve({ ...result, status: 'measured', reason: null, text: choice.message.content });
        });
      });
      req.on('error', () => resolve(result));
      req.end(body);
    });
  }

  return { ...gateway, complete };
}
