'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

function digest(file) {
  try {
    return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function observeState(root, names) {
  const previous = names.map(name => [name, digest(path.join(root, name))]);
  return () => previous.flatMap(([name, before]) => {
    const after = digest(path.join(root, name));
    return before === after ? [] : [{ relPath: name.replace(/\\/g, '/'), before, after }];
  });
}

module.exports = { observeState };
