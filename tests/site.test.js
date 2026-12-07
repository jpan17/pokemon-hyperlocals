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

test("rosters work without optional controls and rejected registrations show actionable RSVP errors", async () => {
  for (const page of ["vgc", "tcg", "attendees"]) {
    const saved = new Map(["document", "window", "location", "sessionStorage", "fetch", "setInterval"]
      .map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
    let rendered;
    let timeout;
    let attendees = [{ name: "Roster Guest" }];
    let registered = false;
    let errorShown;
    let registrationSaved;
    const errorMessage = "You need to update your RSVP to Yes or Maybe on your Profile in order to register for this main event.";
    const polling = [];
    const element = () => ({
      textContent: "", hidden: true, disabled: true, children: [],
      attributes: {}, handlers: {},
      setAttribute(name, value) { this.attributes[name] = value; },
      removeAttribute() {},
      addEventListener(name, callback) { this.handlers[name] = callback; },
      before() {},
      replaceChildren(...children) { this.children = children; }
    });
    const login = element();
    const status = element();
    let statusText = "";
    Object.defineProperty(status, "textContent", {
      get: () => statusText,
      set: value => {
        statusText = value;
        if (value === errorMessage) errorShown?.();
        if (value === `You are registered for ${page.toUpperCase()}!`) registrationSaved?.();
      }
    });
    const list = element();
    const empty = element();
    const button = element();
    list.replaceChildren = function (...children) {
      this.children = children;
      rendered?.();
    };
    const roster = {
      hidden: true,
      querySelector: selector => ({ ul: list, "[data-registration-empty]": empty, "#attendees-empty": empty })[selector] ?? null,
      querySelectorAll: () => []
    };
    const event = {
      dataset: { mainEvent: page },
      querySelector: selector => selector === "#registration-action" ? button : element()
    };
    const selectors = {
      ".nav-login": login,
      "#auth-status": status,
      "#registration-status": status,
      "#attendees-signin": element(),
      "[data-attendees]": page === "attendees" ? roster : null,
      "[data-main-event]": page === "attendees" ? null : event,
      "[data-registered-events], [data-event-roster]": page === "attendees" ? null : roster
    };
    const user = { id: "guest", name: "Signed-in Guest", rsvp: "maybe" };
    const globals = {
      document: { hidden: false, querySelector: selector => selectors[selector] ?? null, createElement: element, addEventListener() {} },
      window: { isSecureContext: true, addEventListener() {} },
      location: { hostname: "127.0.0.1" },
      sessionStorage: { getItem: () => "a".repeat(64), removeItem() {} },
      setInterval: callback => { polling.push(callback); },
      fetch: async (url, options) => {
        const path = new URL(url).pathname;
        if (path === "/session") return Response.json({ user });
        if (path === "/attendees") return Response.json({ attendees });
        if (path === `/events/${page}`) {
          if (options.method === "POST") {
            if (!["yes", "maybe"].includes(user.rsvp)) return Response.json({ error: errorMessage }, { status: 403 });
            registered = JSON.parse(options.body).registered;
            return Response.json({ event: page, registered });
          }
          return Response.json({ event: page, registered, attendees });
        }
        throw new Error(`Unexpected request: ${path}`);
      }
    };
    const waitForRender = () => new Promise((resolve, reject) => {
      rendered = resolve;
      timeout = setTimeout(() => reject(new Error(`${page} roster did not render`)), 2000);
    });
    try {
      for (const [key, value] of Object.entries(globals)) {
        Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
      }
      const initial = waitForRender();
      await import(new URL(`assets/js/app.js?optional-controls=${page}`, root));
      await initial;
      clearTimeout(timeout);
      assert.equal(login.textContent, "Sign Out");
      assert.deepEqual(list.children.map(item => item.textContent), ["Roster Guest"]);
      assert.equal(status.textContent, "");
      if (page !== "attendees") assert.equal(button.disabled, false);
      attendees = [{ name: "Updated Guest" }];
      const refreshed = waitForRender();
      polling[0]();
      await refreshed;
      assert.deepEqual(list.children.map(item => item.textContent), ["Updated Guest"]);
      assert.equal(status.textContent, "");
      clearTimeout(timeout);
      if (page !== "attendees") {
        for (const rsvp of ["no", null]) {
          user.rsvp = rsvp;
          const rejected = new Promise((resolve, reject) => {
            errorShown = resolve;
            timeout = setTimeout(() => reject(new Error("RSVP error was not displayed")), 2000);
          });
          button.handlers.click();
          await rejected;
          clearTimeout(timeout);
          assert.equal(status.textContent, errorMessage);
          assert.equal(status.attributes.role, "alert");
          assert.equal(status.hidden, false);
          assert.equal(button.disabled, false);
          assert.equal(registered, false);
        }
        user.rsvp = "maybe";
        const accepted = new Promise((resolve, reject) => {
          registrationSaved = resolve;
          timeout = setTimeout(() => reject(new Error("Registration did not finish saving")), 2000);
        });
        button.handlers.click();
        await accepted;
        assert.equal(registered, true);
        assert.equal(button.textContent, "Remove registration");
        assert.equal(status.textContent, `You are registered for ${page.toUpperCase()}!`);
      }
    } finally {
      clearTimeout(timeout);
      for (const [key, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete globalThis[key];
      }
    }
  }
});
