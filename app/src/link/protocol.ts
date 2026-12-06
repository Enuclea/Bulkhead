// What Bulkhead and the helper on an agent's machine say to each other, once TLS is up.
// Every message is one frame (frames.ts): JSON with a `t` that says what it is.
//
// From the helper, before it is anyone (only while a pairing code waits):
//   pair      { secret }               the one-time secret from the code it was given
// and Bulkhead's answer, after which the connection closes:
//   paired    { agent }                the helper's certificate is now that agent's key
//   refused   { why }
//
// From Bulkhead, to a paired agent that holds something (anyone else is hung up on, unanswered):
//   hello     { v, agent }             you are in; `agent` is the name Bulkhead knows you by
//   bye       { why }                  this connection is over
//
// From the helper, after hello:
//   cdp.open  { c }                    a CDP client connected to the helper; c numbers it
//   cdp       { c, d }                 one CDP message from that client, as text
//   cdp.close { c }                    that client went away
//   mcp       { r, s, b }              an MCP request body b in conversation s; r numbers the answer
//   mcp.end   { r, s }                 that conversation is over
//   list      { r }                    what /json/list would say
//   version   { r }                    what /json/version would say
//   ping      {}
//
// From Bulkhead, in answer:
//   cdp       { c, d }                 one CDP message for that client
//   cdp.close { c, why }               Bulkhead ended that client's connection
//   mcp       { r, status, body, session }
//   list      { r, pages }
//   version   { r, version }
//   pong      {}
//
// Which agent a connection is never travels: Bulkhead knows it from the certificate.
//
// Pure: no Electron, no Node.

// Offered and required by both ends in the TLS handshake (ALPN). Anything else isn't a helper.
export const LINK_PROTOCOL = 'bulkhead-warp/1';

// How long a stranger has to send its pairing secret.
export const PAIR_WAIT_MS = 5000;
// The helper says something this often, so that each end knows the other is still there...
export const PING_MS = 15_000;
// ...and a connection that has said nothing for this long is treated as gone.
export const QUIET_MS = 45_000;
