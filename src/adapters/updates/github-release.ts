export const githubRelease = (repository: string) => ({
  latest: `https://api.github.com/repos/${repository}/releases/latest`,
  downloads: `https://github.com/${repository}/releases/download/`,
});
