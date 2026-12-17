import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const { Window } = await import(process.env.HAPPY_DOM_MODULE
  ? pathToFileURL(path.resolve(process.env.HAPPY_DOM_MODULE)).href
  : 'happy-dom');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const apiSource = fs.readFileSync(path.join(root, 'v2/api.js'), 'utf8');
const releaseSource = fs.readFileSync(path.join(root, 'v2/release.js'), 'utf8');
const turn = () => new Promise(resolve => setImmediate(resolve));

function appState() {
  return {
    summary: {
      weekStart:'2030-01-01',
      weekEnd:'2030-01-07',
      stayStart:'2030-01-01',
      stayEnd:'2030-12-31',
      periodStart:'2030-01-01',
      periodEnd:'2030-01-31',
      weeklyTotal:999,
      budgetTotal:30,
      categories:[
        {name:'Food',limit:50,spent:10},
        {name:'Shopping',limit:50,spent:20},
        {name:'GLP-1',limit:null,spent:30}
      ]
    }
  };
}

function calendarState() {
  return {
    days: {
      '2030-01-01': { transactions: [
        {category:'Food',usdAmount:10},
        {category:'Shopping & Others',usdAmount:20},
        {category:'GLP-1',usdAmount:30},
        {category:'Unconfigured',usdAmount:40}
      ]},
      '2030-01-08': { transactions: [
        {category:'Food',usdAmount:50}
      ]}
    }
  };
}

function apiHarness(activeView) {
  const w = new Window({
    url:'https://example.test/lexi-spend/v2/',
    settings:{disableCSSFileLoading:true,disableJavaScriptFileLoading:true,disableIframePageLoading:true}
  });
  w.document.body.dataset.activeView = activeView;
  w.localStorage.setItem('lexiSpendPrivateApiCodeV1','fixture-code');
  w.eval(apiSource);
  const messages = [];
  const target = { postMessage: message => messages.push(message) };
  const reply = data => w.dispatchEvent(new w.MessageEvent('message', {
    origin:'https://script.googleusercontent.com', source:target, data
  }));
  reply({type:'lexi-spend-bridge-ready'});
  return {w,messages,reply};
}

{
  const {w,messages,reply} = apiHarness('track');
  const pending = w.SpendApi.call('getAppState',['2030-01-03','THB']);
  await turn();
  assert.equal(messages.length,1);
  reply({type:'lexi-spend-result',id:messages[0].id,ok:true,result:appState()});
  const result = await pending;
  assert.equal(result.summary.weeklyTotal,999,'Track keeps the primary read fast and unchanged');
  assert.equal(messages.length,1,'Track must not add a Calendar request');
  const switched = w.SpendApi.call('getAppState',['2030-01-03','THB']);
  await turn();
  assert.equal(messages.length,2);
  w.document.body.dataset.activeView = 'budget';
  reply({type:'lexi-spend-result',id:messages[1].id,ok:true,result:appState()});
  await switched;
  assert.equal(messages.length,2,'switching to Budget during a Track read adds no reconciliation RPC');
  w.close();
}

{
  const {w,messages,reply} = apiHarness('budget');
  const pending = w.SpendApi.call('getAppState',['2030-01-03','THB']);
  await turn();
  assert.equal(messages.length,1);
  reply({type:'lexi-spend-result',id:messages[0].id,ok:true,result:appState()});
  await turn();
  assert.equal(messages.length,2,'Budget adds one authoritative Calendar read');
  assert.equal(messages[1].functionName,'getCalendarMonth');
  assert.equal(JSON.stringify(messages[1].parameters),JSON.stringify(['2030-01']));
  reply({type:'lexi-spend-result',id:messages[1].id,ok:true,result:calendarState()});
  const result = await pending;
  assert.equal(result.summary.weeklyTotal,30,'weekly spend uses only budgeted categories');
  w.close();
}

{
  const {w,messages,reply} = apiHarness('budget');
  const pending = w.SpendApi.call('getAppState',['2030-02-01','THB']);
  await turn();
  const summary = appState();
  summary.summary.periodStart='2030-01-08';
  summary.summary.periodEnd='2030-02-07';
  summary.summary.weekStart='2030-01-29';
  summary.summary.weekEnd='2030-02-04';
  reply({type:'lexi-spend-result',id:messages[0].id,ok:true,result:summary});
  await turn();
  assert.equal(messages.length,3,'cross-month Budget must send both calendar reads concurrently');
  assert.deepEqual(messages.slice(1).map(message=>JSON.stringify(message.parameters)),['["2030-01"]','["2030-02"]']);
  reply({type:'lexi-spend-result',id:messages[2].id,ok:true,result:{days:{
    '2030-02-01':{transactions:[{category:'Food',usdAmount:11}]}
  }}});
  reply({type:'lexi-spend-result',id:messages[1].id,ok:true,result:{days:{
    '2030-01-29':{transactions:[{category:'Shopping & Others',usdAmount:7}]}
  }}});
  const result=await pending;
  assert.equal(result.summary.weeklyTotal,18,'parallel reads must retain the same weekly spending total');
  w.close();
}

// Older deployed backend resets at the stay-month boundary. Correct the week
// using the original stay start, including the prior month's spending.
{
  const {w,messages,reply} = apiHarness('budget');
  const pending = w.SpendApi.call('getAppState',['2031-05-24','THB']);
  await turn();
  const stale = appState();
  Object.assign(stale.summary, {
    stayStart:'2031-04-24',stayEnd:'2031-06-23',
    periodStart:'2031-05-24',periodEnd:'2031-06-23',
    weekStart:'2031-05-24',weekEnd:'2031-05-30',weeklyTotal:125
  });
  reply({type:'lexi-spend-result',id:messages[0].id,ok:true,result:stale});
  await turn();
  assert.equal(messages.length,2);
  assert.equal(messages[1].parameters[0],'2031-05');
  reply({type:'lexi-spend-result',id:messages[1].id,ok:true,result:{days:{
    '2031-05-21':{transactions:[{category:'Food',usdAmount:100}]},
    '2031-05-23':{transactions:[{category:'Food',usdAmount:25}]},
    '2031-05-24':{transactions:[{category:'Food',usdAmount:10}]},
    '2031-05-25':{transactions:[{category:'Food',usdAmount:500}]}
  }}});
  const result=await pending;
  assert.equal(result.summary.weekStart,'2031-05-22');
  assert.equal(result.summary.weekEnd,'2031-05-28');
  assert.equal(result.summary.weeklyTotal,35);
  assert.equal(result.summary.budgetTotal,stale.summary.budgetTotal);
  w.close();
}
{
  const {w,messages,reply} = apiHarness('budget');
  const pending=w.SpendApi.call('getAppState',['2031-05-23','THB']);
  await turn();
  const stale=appState();
  Object.assign(stale.summary,{stayStart:'2031-04-24',stayEnd:'2031-06-23',periodStart:'2031-04-24',periodEnd:'2031-05-23',weekStart:'2031-05-19',weekEnd:'2031-05-25'});
  reply({type:'lexi-spend-result',id:messages[0].id,ok:true,result:stale});
  await turn();
  reply({type:'lexi-spend-result',id:messages[1].id,ok:false,error:'Calendar unavailable'});
  const result=await pending;
  assert.equal(result.summary.weekStart,'2031-05-22');
  assert.equal(result.summary.weekEnd,'2031-05-28');
  assert.equal(result.summary.weeklyTotal,null,'never reuse an old week total on calendar failure');
  w.close();
}


{
  const w = new Window({url:'https://example.test/lexi-spend/v2/'});
  w.document.body.innerHTML = `
    <button class="lexi-tab" data-view="budget">Budget</button>
    <button id="refreshAppButton">Refresh</button>
    <small id="appVersion" data-version="v1.10"><span id="settingsFrontendVersion">v1.05</span></small>`;
  let refreshes = 0;
  w.document.getElementById('refreshAppButton').addEventListener('click', () => refreshes++);
  w.eval(releaseSource);
  assert.equal(w.document.getElementById('settingsFrontendVersion').textContent,'v1.24');
  w.document.querySelector('[data-view="budget"]').click();
  await new Promise(resolve => w.setTimeout(resolve,1));
  assert.equal(refreshes,0,'opening Budget is cached-only');
  w.document.querySelector('[data-view="budget"]').click();
  await new Promise(resolve => w.setTimeout(resolve,1));
  assert.equal(refreshes,0,'repeat Budget taps remain cached-only');
  w.document.getElementById('refreshAppButton').click();
  assert.equal(refreshes,1,'manual refresh remains available');
  w.close();
}

console.log('PASS Budget consistency: scoped refresh, budget-only weekly total, Shopping alias and v1.24 label.');
