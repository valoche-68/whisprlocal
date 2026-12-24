const fs = require("node:fs");
const assert = require("node:assert/strict");

function preparePages(release, repo, publishedTag, pages) {
  const tag = release.tag_name;
  assert(
    /^v\d+\.\d+\.\d+$/.test(tag) && release.draft === false && release.prerelease === false,
    "Expected a stable release"
  );
  if (publishedTag)
    assert.equal(tag, publishedTag, "The latest release does not match the published tag");

  const version = tag.slice(1);
  const root = `https://github.com/${repo}/releases`;
  const base = `WhisprLocal-${version}-linux-x64`;
  const extensions = ["deb", "AppImage", "tar.gz"];
  const files = extensions.map((ext) => `${base}.${ext}`);
  for (const name of [...files, "SHA256SUMS", "latest-linux.yml"]) {
    const asset = release.assets.find((item) => item.name === name);
    assert(
      asset?.state === "uploaded" && asset.size > 0,
      `Missing or incomplete release asset: ${name}`
    );
    assert.equal(
      asset.browser_download_url,
      `${root}/download/${tag}/${name}`,
      `Invalid asset URL for ${name}`
    );
  }

  const source = pages["index.html"];
  const original = source.match(/class="brand-version">(\d+\.\d+\.\d+)<\/span>/)?.[1];
  assert(original, "Missing homepage version");
  // SVG coordinates can look like version numbers. Leave the illustrations intact.
  const home = source.replace(
    /<svg\b[\s\S]*?<\/svg>|(?<![\d.])(\d+\.\d+\.\d+)(?!\d|\.\d)/g,
    (text, number) => {
      if (!number) return text;
      assert.equal(number, original, "Inconsistent homepage versions");
      return version;
    }
  );
  const translations = home.match(
    /var TRANSLATIONS = \{\s*fr: \{([\s\S]*?)\},\s*en: \{([\s\S]*?)\}\s*\};/
  );
  assert(translations, "Missing French or English homepage translations");
  const commands = [
    `sudo apt install ./${base}.deb`,
    `chmod +x ./${base}.AppImage`,
    `./${base}.AppImage`,
    `./${base}.AppImage --appimage-extract-and-run`,
    `tar -xzf ./${base}.tar.gz`,
    `bash ./${base}/resources/install.sh`,
  ];
  for (const [language, section] of Object.entries({
    html: home.slice(0, translations.index),
    fr: translations[1],
    en: translations[2],
  })) {
    // The fallback HTML uses real newlines, the translated snippets use escaped ones.
    const lines = section.split(/\r?\n|\\n|<\/code>|",/);
    for (const command of commands) {
      assert(lines.includes(command), `Missing ${language} installation command: ${command}`);
    }
    const label = section.match(/(?:data-i18n="dl_spec_ver">|dl_spec_ver: )([^<\n]+)/)?.[1];
    assert(label?.includes(version), `Missing ${language} version label`);
  }
  assert(
    pages["fr/index.html"].includes('location.replace("../?lang=fr"'),
    "Missing French redirect"
  );

  const rendered = { "index.html": home };
  for (const path of ["classic/index.html", "classic/fr/index.html"]) {
    let html = pages[path];
    for (const ext of extensions) {
      const marker = `href="${root}/latest" data-package="${ext}"`;
      assert(html.includes(marker), `Missing ${ext} link in ${path}`);
      html = html.replace(marker, `href="${root}/download/${tag}/${base}.${ext}"`);
    }
    rendered[path] = html;
  }
  for (const [path, html] of Object.entries(rendered)) {
    const links = Array.from(
      html.matchAll(/href="([^"]*\/releases\/download\/[^"]+)"/g),
      (match) => match[1]
    );
    assert.deepEqual(
      links.sort(),
      files.map((name) => `${root}/download/${tag}/${name}`).sort(),
      `Invalid package links in ${path}`
    );
  }
  return rendered;
}

if (require.main === module) {
  try {
    const release = JSON.parse(fs.readFileSync(0, "utf8"));
    const paths = ["index.html", "fr/index.html", "classic/index.html", "classic/fr/index.html"];
    const pages = Object.fromEntries(
      paths.map((path) => [path, fs.readFileSync(`_site/${path}`, "utf8")])
    );
    const rendered = preparePages(
      release,
      process.env.GITHUB_REPOSITORY,
      process.env.PUBLISHED_TAG,
      pages
    );
    for (const [path, html] of Object.entries(rendered)) fs.writeFileSync(`_site/${path}`, html);
    console.log(
      `Validated all package links and installation instructions for ${release.tag_name}.`
    );
  } catch (error) {
    console.error(`::error::Website validation failed: ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = preparePages;
