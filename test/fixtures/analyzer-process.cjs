const { spawn } = require('node:child_process');
const { Socket } = require('node:net');
const { writeFileSync } = require('node:fs');

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  input += chunk;
});
process.stdin.on('end', () => {
  const request = JSON.parse(input);
  const fields = request.pgn.split('|');
  switch (fields[0]) {
    case 'cooperate':
    case 'hang': {
      const descendant = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        stdio: 'ignore',
      });
      writeFileSync(fields[1], JSON.stringify({ python: process.pid, descendant: descendant.pid }));
      if (fields[0] === 'cooperate') {
        const control = new Socket({ fd: 3, readable: true, writable: false });
        let command = '';
        control.on('data', (chunk) => {
          command += chunk;
        });
        control.once('end', () => {
          if (command !== 'cancel\n') return;
          descendant.once('exit', () => {
            process.exitCode = 5;
          });
          descendant.kill();
        });
      } else {
        setInterval(() => {}, 1000);
      }
      break;
    }
    case 'stdout':
      process.stdout.write('x'.repeat(2048));
      break;
    case 'stderr':
      process.stderr.write('x'.repeat(2048));
      break;
    case 'wrong-version':
      process.stdout.write('{"version":3}');
      break;
    case 'invalid':
      process.stdout.write('{');
      break;
    case 'exit':
      process.exitCode = Number(fields[1]);
      break;
    case 'signal':
      process.kill(process.pid, 'SIGKILL');
      break;
    default:
      if (
        !process.argv.includes('--json-input') ||
        request.version !== 2 ||
        request.pgn !== '[Result "1-0"]\n\n1. e4 e5 1-0\n' ||
        request.side !== 'black' ||
        process.env.DATABASE_URL !== undefined ||
        process.env.TEST_ANALYZER_SECRET !== undefined
      ) {
        process.exitCode = 3;
        break;
      }
      process.stdout.write(
        JSON.stringify({
          version: 2,
          engine_version: 'Stockfish fixture',
          settings: request.settings,
          analyzed_positions: 1,
          mistakes: [],
        }),
      );
  }
});
