// `npm test` loads this file before the tests. The tests must never call a real model provider:
// with an API key in the shell, every call costs money.
delete process.env.FIREWORKS_API_KEY;
delete process.env.BASETEN_API_KEY;

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const realFetch = globalThis.fetch;

globalThis.fetch = async (input, init) => {
  const { hostname } = new URL(input instanceof Request ? input.url : input);
  if (!LOCAL_HOSTS.has(hostname)) throw new Error(`Tests must not call ${hostname}`);
  return realFetch(input, init);
};
