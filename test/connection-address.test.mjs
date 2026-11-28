import assert from 'node:assert/strict';
import test from 'node:test';
import { formatConnectionAddress, parsePastedConnectionAddress, splitConnectionAddress } from '../overlay-ui.mjs';

test('separate host and port fields compose a TCP target', () => {
  assert.equal(formatConnectionAddress(' 192.168.1.20 ', ' 17861 '), '192.168.1.20:17861');
  assert.equal(formatConnectionAddress('room.example', '65535'), 'room.example:65535');
  assert.equal(formatConnectionAddress('2001:db8::1', '17861'), '[2001:db8::1]:17861');
  assert.deepEqual(splitConnectionAddress('room.example:17861'), { host: 'room.example', port: '17861' });
});

test('saved WebSocket addresses retain their protocol, path and port', () => {
  for (const address of ['wss://room.example/together', 'ws://room.example:17861/together']) {
    const { host, port } = splitConnectionAddress(address);
    assert.equal(formatConnectionAddress(host, port), address);
  }
  assert.equal(splitConnectionAddress('wss://room.example/together').port, '443');
});

test('connection requires an explicit valid port and host', () => {
  for (const port of ['', '0', '65536', '1e3', '-1']) {
    assert.throws(() => formatConnectionAddress('room.example', port), /1-65535/);
  }
  for (const host of ['', 'room.example:80', 'room.example/path', 'user@room.example']) {
    assert.throws(() => formatConnectionAddress(host, '17861'));
  }
});

test('pasted IP and domain addresses split into their original host and port', () => {
  assert.deepEqual(parsePastedConnectionAddress(' 192.168.1.2:17861\r\n'), { host: '192.168.1.2', port: '17861' });
  assert.deepEqual(parsePastedConnectionAddress('room.example:443'), { host: 'room.example', port: '443' });
  assert.deepEqual(parsePastedConnectionAddress('[2001:db8::1]:17861'), { host: '[2001:db8::1]', port: '17861' });
});

test('pasting an individual field or malformed address is left to normal input', () => {
  for (const text of ['192.168.1.2', 'room.example', '17861', 'room.example:0', 'room.example:65536',
    'room.example:80/path', 'room.example:80 123456', 'user@room.example:80', '[not-ipv6]:80']) {
    assert.equal(parsePastedConnectionAddress(text), null);
  }
});
