"use strict";

// Match an older, unqualified download to the file verified by the Hub.
// The name alone can be reused by an unrelated import between two Hub visits.
function fileIdentity(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

module.exports = { fileIdentity };
