'use strict';

const fs = require('node:fs');

// Used in the synchronous search worker. Split on LF bytes before decoding
// so multibyte characters survive chunk boundaries. Only a single long line
// can span multiple blocks; never retain an entire rollout to iterate it.
function* utf8Lines(file) {
  const block = Buffer.allocUnsafe(64 * 1024);
  const fd = fs.openSync(file, 'r');
  const parts = [];
  try {
    let length;
    while ((length = fs.readSync(fd, block, 0, block.length, null)) > 0) {
      const bytes = block.subarray(0, length);
      let start = 0, end;
      while ((end = bytes.indexOf(10, start)) !== -1) {
        if (parts.length) {
          parts.push(bytes.subarray(start, end));
          const line = Buffer.concat(parts).toString('utf8');
          parts.length = 0;
          yield line;
        } else yield bytes.toString('utf8', start, end);
        start = end + 1;
      }
      if (start < length) parts.push(Buffer.from(bytes.subarray(start)));
    }
    if (parts.length) yield Buffer.concat(parts).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = { utf8Lines };
