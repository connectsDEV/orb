// Bind browser exports to a real loopback origin, isolated to this test file.
export function browserTab(t, url) {
  const location = new URL(url);
  const fetch = globalThis.fetch;
  const storage = new Map();
  const globals = {
    location,
    history: { replaceState(_state, _title, path) { location.href = new URL(path, location); } },
    sessionStorage: {
      setItem: storage.set.bind(storage), getItem: key => storage.get(key) ?? null, removeItem: storage.delete.bind(storage),
    },
    fetch: (path, init) => fetch(new URL(path, location), {
      ...init, headers: { ...init.headers, Origin: location.origin },
    }),
  };
  for (const [key, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => original ? Object.defineProperty(globalThis, key, original) : delete globalThis[key]);
  }
}
