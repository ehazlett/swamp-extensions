// Run separately so the ordinary suite needs no subprocess permission.
if (import.meta.main) {
  let hits = 0;
  const trap = Deno.serve({
    hostname: "127.0.0.1",
    port: 0,
    onListen: () => {},
  }, () => {
    hits++;
    return new Response(null, { status: 502 });
  });
  const proxy = "http://127.0.0.1:" + trap.addr.port;
  try {
    const child = new Deno.Command(Deno.execPath(), {
      args: [
        "test",
        "--cached-only",
        "--allow-read",
        "--allow-write",
        "--allow-net=127.0.0.1",
        "--filter",
        "direct loopback",
        new URL("./nox_test.ts", import.meta.url).pathname,
      ],
      env: {
        HTTP_PROXY: proxy,
        http_proxy: proxy,
        NO_PROXY: "",
        no_proxy: "",
        ALL_PROXY: proxy,
        all_proxy: proxy,
      },
      stdout: "inherit",
      stderr: "inherit",
    });
    const result = await child.spawn().status;
    if (hits !== 0 || !result.success) {
      throw new Error("proxy isolation failed");
    }
    console.log("Loopback proxy received zero requests");
  } finally {
    await trap.shutdown();
  }
}
