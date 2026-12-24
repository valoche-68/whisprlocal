const fs = require("node:fs");
const { PassThrough } = require("node:stream");
const { finished, pipeline } = require("node:stream/promises");
const tar = require("tar");
const unbzip2 = require("unbzip2-stream");

// unbzip2-stream produces a legacy Node stream. tar 8 consumes an async iterable
// and can finish at the tar end marker before the bzip2 checksum is read.
async function readBzip2Archive(source, consume) {
  await pipeline(source, unbzip2(), new PassThrough(), async (stream) => {
    await consume(stream.iterator({ destroyOnReturn: false }));
    stream.resume();
    await finished(stream);
  });
}

function extractBzip2Archive(archivePath, cwd) {
  return readBzip2Archive(fs.createReadStream(archivePath), (input) => tar.x({ input, cwd }));
}

module.exports = { extractBzip2Archive, readBzip2Archive };
