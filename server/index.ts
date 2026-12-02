import homepage from "../client/index.html"

const port = Number(process.env.PORT ?? 3000)
Bun.serve({
  hostname: "127.0.0.1",
  port,
  routes: {
    "/": homepage,
    "/health": () => Response.json({ status: "ok" }),
  },
  fetch: () => new Response("Not found", { status: 404 }),
})
console.log(`PracticeRelay listening on http://127.0.0.1:${port}`)
