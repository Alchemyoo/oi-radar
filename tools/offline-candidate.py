#!/usr/bin/env python3
"""Train and validate a candidate without changing the deployed trading model."""
import argparse
import json
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parent.parent
LIVE = 'meta-label-model.json'
CANDIDATE = 'meta-label-candidate.json'
VALIDATION = 'validation.json'


def annotate(root):
    root = Path(root)
    live = json.loads((root / LIVE).read_text(encoding='utf8'))
    candidate = json.loads((root / CANDIDATE).read_text(encoding='utf8'))
    validation = json.loads((root / VALIDATION).read_text(encoding='utf8'))
    scope = validation['scope']
    if candidate['modelSha256'] != scope['metaModelSha256']:
        raise RuntimeError('Candidate model fingerprint differs from validation')
    if candidate['datasetSha256'] != scope['datasetSha256']:
        raise RuntimeError('Candidate dataset fingerprint differs from validation')
    if candidate['thresholds'] != live['thresholds']:
        raise RuntimeError('Candidate changed production rule thresholds')
    scope.update(metaModelArtifact=CANDIDATE, modelPublication='candidate-only',
                 productionModelSha256=live['modelSha256'])
    block = validation['metaLabelAblation']
    block['publication'] = {'status': 'candidate-only', 'productionModelSha256': live['modelSha256'],
                            'candidateModelSha256': candidate['modelSha256']}
    notice = '候选模型仅离线训练与留档，未替换生产模型；表中联立条件为候选对照，不表示当前生产权重的实盘表现。'
    block['note'] = notice + ' ' + block.get('note', '')
    for rows in [block['rows'], block['diagnostics']['walkForwardAblation']['rows']]:
        for row in rows:
            row['matchesProductionRule'] = bool(row.get('isProdActive'))
            row['isProdActive'] = False
            row['label'] = row.get('label', '').replace('生产联立', '候选对照联立')
    validation.setdefault('warnings', []).insert(0, notice)
    (root / VALIDATION).write_text(json.dumps(validation, ensure_ascii=False, indent=2) + '\n', encoding='utf8')
    return scope


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--universe', type=int, default=30)
    args = parser.parse_args()
    if args.universe < 1:
        parser.error('--universe must be positive')
    frozen = {name: (ROOT / name).read_bytes() for name in [LIVE, 'meta-label.js']}
    subprocess.run([sys.executable, 'offline-validator.py', '--universe', str(args.universe),
                    '--output', VALIDATION, '--model-output', CANDIDATE], cwd=ROOT, check=True)
    if any((ROOT / name).read_bytes() != data for name, data in frozen.items()):
        raise RuntimeError('Offline training unexpectedly changed production model bytes')
    code = "const fs=require('fs'),m=require('./meta-label.js');for(const n of process.argv.slice(1)){const x=JSON.parse(fs.readFileSync(n,'utf8'));if(!m.isValidModel(x,true))throw Error('Invalid model '+n);}"
    subprocess.run(['node', '-e', code, LIVE, CANDIDATE], cwd=ROOT, check=True)
    scope = annotate(ROOT)
    print('Candidate only; production model unchanged: ' + scope['productionModelSha256'])


if __name__ == '__main__':
    main()
