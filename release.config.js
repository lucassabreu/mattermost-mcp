/**
 * semantic-release configuration. The plugin order is fixed on purpose:
 * commit-analyzer determines the bump type from commit messages, then
 * release-notes-generator and changelog prepare the text and the file, then npm writes
 * the version and publishes the package, then github publishes the release with notes, and last
 * git commits the changed files back to the repository. If git is placed before npm,
 * the commit would contain package.json with the old version. The plugin versions are the same as in
 * clouds-messenger-mcp, checked against the npm registry:
 * semantic-release 25.0.9, @semantic-release/commit-analyzer 13.0.1,
 * @semantic-release/release-notes-generator 14.1.1, @semantic-release/changelog 7.0.0,
 * @semantic-release/npm 13.1.5, @semantic-release/github 12.0.9,
 * @semantic-release/git 11.0.1.
 *
 * No plugin needs explicit config: changelog writes CHANGELOG.md in the root,
 * npm publishes the package from the root (the `files: ["build"]` field in package.json already limits
 * the tarball contents, so we do not override `pkgRoot`), git by default commits
 * CHANGELOG.md, package.json and package-lock.json with the message
 * `chore(release): <version> [skip ci]`. The [skip ci] marker stops the release commit from
 * triggering the workflow again and looping.
 *
 * The package is already on the 1.x branch, so the major zero rule (breaking -> minor) is not needed:
 * a breaking change normally releases the next MAJOR.
 *
 * Manual step before the first release (done once, at release time, not during preparation).
 * The repository has no tags, and without a tag semantic-release treats the history as empty and
 * releases 1.0.0, which is already taken on npm. The base tag is placed on commit 3c6dd0d,
 * from which the last version 1.1.2 was published:
 *   git tag v1.1.2 3c6dd0d && git push origin v1.1.2
 * After that the first run sees a feat commit after the tag and computes 1.2.0. Version
 * 1.2.0 is already written to package.json by hand, which does no harm: npm version is called
 * with --allow-same-version.
 */
export default {
  plugins: [
    '@semantic-release/commit-analyzer',
    '@semantic-release/release-notes-generator',
    '@semantic-release/changelog',
    '@semantic-release/npm',
    '@semantic-release/github',
    '@semantic-release/git',
  ],
};
