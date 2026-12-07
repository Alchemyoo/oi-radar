const {test}=require('node:test');
const a=require('node:assert/strict');
const {execFileSync}=require('node:child_process');
const path=require('node:path');
const code=`import importlib.util,json,pathlib,sys,tempfile
spec=importlib.util.spec_from_file_location('candidate',sys.argv[1]); m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
case=sys.argv[2]
with tempfile.TemporaryDirectory() as tmp:
 root=pathlib.Path(tmp)
 live={'modelSha256':'live-hash','thresholds':{'vetoBelow':0.42}}
 candidate={'modelSha256':'candidate-hash','datasetSha256':'dataset-hash','thresholds':dict(live['thresholds'])}
 row={'isProdActive':True,'label':'生产联立','meanR':-0.3}
 v={'scope':{'metaModelSha256':'candidate-hash','datasetSha256':'dataset-hash'},'metaLabelAblation':{'rows':[dict(row)],'diagnostics':{'oofMetrics':{'lightgbm':{'rocAuc':0.40},'logisticRegression':{'rocAuc':0.60}},'walkForwardAblation':{'rows':[dict(row)]}}},'warnings':[]}
 if case=='hash': candidate['modelSha256']='bad'
 if case=='dataset': candidate['datasetSha256']='bad'
 if case=='threshold': candidate['thresholds']['vetoBelow']=0.30
 for name,obj in [(m.LIVE,live),(m.CANDIDATE,candidate),(m.VALIDATION,v)]: (root/name).write_text(json.dumps(obj))
 before=(root/m.LIVE).read_bytes(); cbefore=(root/m.CANDIDATE).read_bytes()
 try:
  scope=m.annotate(root)
 except RuntimeError:
  assert case in ('hash','dataset','threshold')
  assert (root/m.LIVE).read_bytes()==before
 else:
  assert case=='valid'
  assert (root/m.LIVE).read_bytes()==before
  assert (root/m.CANDIDATE).read_bytes()==cbefore
  out=json.loads((root/m.VALIDATION).read_text())
  assert scope['metaModelArtifact']==m.CANDIDATE and scope['modelPublication']=='candidate-only'
  assert scope['productionModelSha256']==live['modelSha256']
  assert out['metaLabelAblation']['rows'][0]['isProdActive'] is False
  assert out['metaLabelAblation']['rows'][0]['matchesProductionRule'] is True
  assert out['metaLabelAblation']['rows'][0]['meanR']==-0.3
  assert out['metaLabelAblation']['diagnostics']['oofMetrics']['lightgbm']['rocAuc']==0.40
  assert out['metaLabelAblation']['diagnostics']['walkForwardAblation']['rows'][0]['isProdActive'] is False
print('OK')
`;
for(const kind of ['valid','hash','dataset','threshold']){
 test('candidate-only validation preserves production and enforces '+kind,()=>{
  a.equal(execFileSync('python3',['-B','-c',code,path.join(__dirname,'tools/offline-candidate.py'),kind],{encoding:'utf8'}).trim(),'OK');
 });
}
