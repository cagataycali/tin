// HTTP hello: GET / answers "hello" (text/plain), with Deno's own server.
Deno.serve({ hostname: '127.0.0.1', port: Number(Deno.env.get('PORT')), onListen() {} }, () => new Response('hello', { headers: { 'content-type': 'text/plain' } }))
