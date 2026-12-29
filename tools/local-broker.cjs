// Local MQTT broker for testing without internet: MQTT over WebSocket on ws://localhost:9001
// Setup once:  npm install --no-save aedes@0.51 websocket-stream
// Run:         node tools/local-broker.cjs   then open the app with ?broker=ws://localhost:9001
const aedes = require('aedes')();
const http = require('http');
const ws = require('websocket-stream');
const port = Number(process.env.PORT || 9001);
const server = http.createServer();
ws.createServer({ server }, aedes.handle);
server.listen(port, () => console.log(`MQTT over WebSocket: ws://localhost:${port}`));
aedes.on('client', c => console.log('client +', c.id));
aedes.on('clientDisconnect', c => console.log('client -', c.id));
