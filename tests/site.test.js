import assert from "node:assert/strict";
import { access, readFile, readdir } from "node:fs/promises";
import { test } from "node:test";

const root = new URL("../", import.meta.url);
const pages = (await readdir(root)).filter(file => file.endsWith(".html"));

test("public pages retain working local links, stylesheets, scripts, and form actions", async () => {
  for (const page of pages) {
    const url = new URL(page, root);
    const html = await readFile(url, "utf8");
    for (const [, reference] of html.matchAll(/(?:href|src|action)="([^"]+)"/g)) {
      if (reference.startsWith("#") || /^[a-z][a-z\d+.-]*:/i.test(reference)) continue;
      const target = new URL(reference, url);
      target.hash = "";
      target.search = "";
      await assert.doesNotReject(access(target), `${page}: missing ${reference}`);
    }
  }
});

test("frontend and shared module imports resolve after moving assets into folders", async () => {
  for (const folder of ["assets/js/", "shared/"]) {
    const directory = new URL(folder, root);
    for (const file of (await readdir(directory)).filter(file => file.endsWith(".js"))) {
      const url = new URL(file, directory);
      const source = await readFile(url, "utf8");
      for (const [, reference] of source.matchAll(/\bfrom\s+["'](\.[^"']+)["']/g)) {
        await assert.doesNotReject(access(new URL(reference, url)), `${folder}${file}: missing ${reference}`);
      }
    }
  }
});
