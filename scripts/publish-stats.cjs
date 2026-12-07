
const fs = require("node:fs/promises");

const BRANCH = "stats";

const FILES = [
  "assets/github-stats/stats-dark.svg",
  "assets/github-stats/stats-light.svg",
  "assets/github-stats/languages-dark.svg",
  "assets/github-stats/languages-light.svg",
];

module.exports = async ({ github, context, core }) => {
  const { owner, repo } = context.repo;

  // Read generated SVG files.
  const files = await Promise.all(
    FILES.map(async (path) => ({
      path,
      content: await fs.readFile(path, "utf8"),
    }))
  );

  // Check existing stats branch.
  let branchExists = false;

  try {
    await github.rest.git.getRef({
      owner,
      repo,
      ref: `heads/${BRANCH}`,
    });

    branchExists = true;
  } catch (error) {
    if (error.status !== 404) {
      throw error;
    }
  }

  // Skip publishing if nothing changed.
  if (branchExists) {
    const unchanged = await Promise.all(
      files.map(async ({ path, content }) => {
        try {
          const { data } =
            await github.rest.repos.getContent({
              owner,
              repo,
              path,
              ref: BRANCH,
            });

          if (
            Array.isArray(data) ||
            data.type !== "file" ||
            !data.content
          ) {
            return false;
          }

          const remoteContent = Buffer.from(
            data.content.replace(/\s/g, ""),
            "base64"
          ).toString("utf8");

          return remoteContent === content;
        } catch (error) {
          if (error.status === 404) {
            return false;
          }

          throw error;
        }
      })
    );

    if (unchanged.every(Boolean)) {
      core.info("Statistics unchanged. Skipping commit.");
      return;
    }
  }

  // Create a new tree containing only statistics files.
  const tree = await github.rest.git.createTree({
    owner,
    repo,
    tree: files.map(({ path, content }) => ({
      path,
      mode: "100644",
      type: "blob",
      content,
    })),
  });

  // Create a new root commit without parent history.
  const commit = await github.rest.git.createCommit({
    owner,
    repo,
    message: "chore(stats): update generated statistics",
    tree: tree.data.sha,
    parents: [],
  });

  // Replace the stats branch reference.
  if (branchExists) {
    await github.rest.git.updateRef({
      owner,
      repo,
      ref: `heads/${BRANCH}`,
      sha: commit.data.sha,
      force: true,
    });
  } else {
    await github.rest.git.createRef({
      owner,
      repo,
      ref: `refs/heads/${BRANCH}`,
      sha: commit.data.sha,
    });
  }

  core.info(
    `Statistics published: ${commit.data.sha}`
  );
};
