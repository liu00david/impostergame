interface Env {
  Main: DurableObjectNamespace;
}

declare namespace Cloudflare {
  // eslint-disable-next-line @typescript-eslint/no-empty-object-type
  interface Env extends globalThis.Env {}
}
