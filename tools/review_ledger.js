#!/usr/bin/env node
/* 命令行影子账本自我纠错复盘脚本：
 * 用法：node tools/review_ledger.js <exported-ledger.json> [--json]
 * 直接读取前端「📥 导出完整账本」导出的 JSON，输出严格防过拟合的四维归因纠错报告。 */
'use strict';
const fs=require('node:fs');
const path=require('node:path');
const LedgerSelfReview=require(path.join(__dirname,'..','ledger-self-review.js'));

function main(){
  const args=process.argv.slice(2);
  const asJson=args.includes('--json');
  const fileArg=args.find(a=>!a.startsWith('--'));
  if(!fileArg){
    console.error('用法: node tools/review_ledger.js <导出的账本.json> [--json]');
    process.exit(2);
  }
  const raw=JSON.parse(fs.readFileSync(fileArg,'utf8'));
  const res=LedgerSelfReview.analyze(raw);
  if(asJson){
    process.stdout.write(JSON.stringify(res,null,2)+'\n');
  }else{
    process.stdout.write(LedgerSelfReview.buildMarkdownReport(res)+'\n');
  }
}

if(require.main===module)main();
