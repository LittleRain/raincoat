import fs from 'node:fs'
import { scoreBlockingQuestion } from '../src/open-loop.js'

const rows = fs.readFileSync(new URL('./fixtures/open-loop-corpus.jsonl', import.meta.url), 'utf8')
  .trim().split('\n').map(line => JSON.parse(line))
const split = process.argv.includes('--blind') ? 'blind' : 'dev'
const selected = rows.filter(row => row.split === split)
let tp = 0, fp = 0, tn = 0, fn = 0, hardFp = 0, hardTotal = 0
const errors = []
for (const row of selected) {
  const result = scoreBlockingQuestion(row.text)
  const predicted = result.blocking
  if (row.label === 'open') {
    if (predicted) tp += 1
    else { fn += 1; errors.push({ ...row, predicted, rule: result.rule, score: result.score }) }
  } else {
    if (predicted) { fp += 1; errors.push({ ...row, predicted, rule: result.rule, score: result.score }) }
    else tn += 1
    if (row.hard) { hardTotal += 1; if (predicted) hardFp += 1 }
  }
}
const recall = tp + fn === 0 ? 1 : tp / (tp + fn)
const fpr = fp + tn === 0 ? 0 : fp / (fp + tn)
const hardFpr = hardTotal === 0 ? 0 : hardFp / hardTotal
console.log(JSON.stringify({ split, rows: selected.length, tp, fp, tn, fn, recall, fpr, hardFpr }, null, 2))
if (errors.length > 0) {
  console.log('\nerrors:')
  for (const error of errors) console.log(`- [${error.label}] ${error.rule} score=${error.score} :: ${error.text}`)
}
if (hardFpr > 0.05 || recall < 0.8) process.exit(1)
