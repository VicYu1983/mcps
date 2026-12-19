/** runTool / resolveToolBinary 測試用的假 CLI。 */
const mode = process.argv[2]

if (mode === 'ok') {
  process.stdout.write(JSON.stringify({ ok: true, args: process.argv.slice(3) }))
} else if (mode === 'fail') {
  process.stderr.write('stub failure')
  process.exitCode = 3
} else if (mode === 'sleep') {
  setInterval(() => {}, 1_000)
} else if (mode === 'env') {
  process.stdout.write(process.env.GITHUB_TOKEN ?? 'absent')
} else if (mode === 'spam') {
  process.stdout.write('x'.repeat(2_000_000))
} else {
  process.stdout.write(`unknown mode: ${String(mode)}`)
}
