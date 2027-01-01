// Stands in for the elevated helper (win32.ps1 in foreground mode): it dials the driver's named pipe,
// says hello with the one-time key, then answers one JSON line at a time. Flags pick how it misbehaves:
//   --pipe <name> --key <key>   dial \\.\pipe\<name> and answer calls (op 'crash' exits the helper)
//   --crash --stderr <text>     never dial; write a launcher error to stderr and exit non-zero
//   --silent                    never dial and stay alive, like a UAC prompt nobody answers
import { connect } from 'node:net';
import { createInterface } from 'node:readline';

const arg = (name) => {
  const at = process.argv.indexOf(name);
  return at === -1 ? undefined : process.argv[at + 1];
};

if (process.argv.includes('--crash')) {
  process.stderr.write(`${arg('--stderr') ?? 'Start-Process : 无法启动'}\n`);
  process.exit(1);
} else if (process.argv.includes('--silent')) {
  setInterval(() => {}, 60_000);
} else {
  const socket = connect(`\\\\.\\pipe\\${arg('--pipe')}`);
  socket.on('error', () => process.exit(2));
  socket.on('connect', () => socket.write(`${JSON.stringify({ hello: arg('--key') })}\n`));
  createInterface({ input: socket }).on('line', line => {
    const { id, op, args } = JSON.parse(line);
    if (op === 'crash') process.exit(3);
    socket.write(`${JSON.stringify({ id, data: { op, args } })}\n`);
  });
  socket.on('close', () => process.exit(0));
}
