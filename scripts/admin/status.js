const byId = (id) => document.getElementById(id)
const format = new Intl.DateTimeFormat('ja-JP', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
})
function displayDate(iso) {
  return iso && Number.isFinite(Date.parse(iso)) ? format.format(new Date(iso)) : '—'
}
function show(id, text) {
  if (byId(id).textContent !== text) byId(id).textContent = text
}
function render(status) {
  const { connected, running, updated, checked, count, error, source } = status
  show('state', running ? '同期中' : error ? '同期を要確認' : connected ? '自動同期中' : '未接続')
  byId('state').dataset.tone = running ? 'busy' : error ? 'error' : connected ? 'active' : 'idle'
  show('count', count + ' 件')
  show('updated', displayDate(updated))
  show('checked', displayDate(checked))
  show('error', error || '')
  byId('error').hidden = !error
  byId('linked').hidden = !connected
  byId('setup').hidden = connected
  byId('refresh').disabled = running
  byId('token').disabled = connected || running
  byId('connect').querySelector('button').disabled = connected || running
  const snapshot =
    source === 'connector'
      ? '取り込み済みの記事を表示しています。'
      : source === 'api'
        ? '現在は前回の同期時点の記事を表示しています。'
        : 'まだ記事を取り込んでいません。'
  show(
    'explain',
    connected
      ? '同期サーバーが動いている間、30 秒ごとに Notion の変更を確認します。'
      : snapshot +
          'Notion での編集や掲載状態の変更を自動で反映するには、Notion に接続してください。',
  )
}
function unavailable(message) {
  show('state', '確認できません')
  byId('state').dataset.tone = 'error'
  show('error', message)
  show('explain', '')
  byId('error').hidden = false
  byId('setup').hidden = true
  byId('linked').hidden = true
  byId('token').disabled = true
}
async function poll() {
  try {
    const response = await fetch('/_sync/status', {
      cache: 'no-store',
      mode: 'same-origin',
      redirect: 'error',
    })
    if (!response.ok) throw new Error()
    render(await response.json())
  } catch {
    unavailable('同期サーバーに接続できません。起動状態を確認してください。自動で再試行します。')
  } finally {
    setTimeout(poll, 4000)
  }
}
if (location.hostname === '127.0.0.1' && location.protocol === 'http:') {
  poll()
} else {
  unavailable('ローカルの同期サーバーが表示する 127.0.0.1 のアドレスで開いてください。')
}
