// Optional offline handoff. The source page also opens directly from the checkout.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const source = resolve(import.meta.dirname, "school");
const target = resolve(import.meta.dirname, ".scratch");
const load = (path: string) => readFile(resolve(source, path), "utf8");
let page = await load("index.html");
for (const [tag, file] of page.matchAll(/<link rel="stylesheet" href="([\w.-]+)"\s*\/?>/g)) {
  let css = await load(file);
  for (const [url, path] of css.matchAll(/url\(["']?([./\w-]+\.woff2)["']?\)/g)) {
    const font = await readFile(resolve(source, path));
    css = css.replace(url, `url(data:font/woff2;base64,${font.toString("base64")})`);
  }
  page = page.replace(tag, () => `<style>\n${css}\n</style>`);
}
for (const [tag, file] of page.matchAll(/<script src="([\w.-]+)"><\/script>/g)) {
  const code = await load(file);
  if (/<\/script/i.test(code)) throw new Error(`Cannot inline ${file}`);
  page = page.replace(tag, () => `<script>\n${code}\n</script>`);
}
if (/<script src=|<link rel="stylesheet"|url\(["']?\.\./.test(page))
  throw new Error("The HTML still needs local assets");
const licenses = await Promise.all(
  ["atkinson", "bricolage"].map((font) =>
    load(`licenses/${font}-OFL.txt`),
  ),
);
const text = licenses.join("\n\n").replaceAll("&", "&amp;").replaceAll("<", "&lt;");
page = page.replace("</body>", () => `<template id="font-licenses">${text}</template>\n</body>`);
await mkdir(target, { recursive: true });
const output = resolve(target, "after-the-bell.html");
await writeFile(output, page);
console.log(output);
