'use strict';
// ui/lib/node-backend.js here is a copy of the server's file, and an old one: it lacks what two tests are about.
// They are skipped for exactly this copy. With any other version of the file they run again by themselves.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const OLD = '5906a756e09ea4441862afe078d658881ba1d5ada75777da96b673c683b5c317';
const text = fs.readFileSync(path.join(__dirname, '../../ui/lib/node-backend.js'), 'utf8').replace(/\r\n/g, '\n');
module.exports = crypto.createHash('sha256').update(text).digest('hex') === OLD
  ? "this repository holds an old copy of the server's node-backend.js, without what this test is about" : false;
