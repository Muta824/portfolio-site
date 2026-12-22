const initial = document.currentScript.dataset.generation

// The site is replaced as a unit. Never reload a reader halfway through a build.
async function checkVersion() {
  try {
    if (document.hidden) return
    const response = await fetch('/_version', { cache: 'no-store' })
    if (response.ok && (await response.text()) !== initial) location.reload()
  } catch {
    // The local server may be restarting.
  } finally {
    setTimeout(checkVersion, 4500)
  }
}
setTimeout(checkVersion, 4500)
