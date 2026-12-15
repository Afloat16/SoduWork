export function selectedRepositoryBranch(branches, value) {
  return branches?.includes(value) ? value : ''
}
