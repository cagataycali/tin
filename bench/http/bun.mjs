// HTTP hello: GET / answers "hello" (text/plain), with Bun's own server.
Bun.serve({ hostname: '127.0.0.1', port: Number(process.env.PORT), fetch: () => new Response('hello', { headers: { 'content-type': 'text/plain' } }) })
