const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { JSDOM } = require('jsdom');
const html = fs.readFileSync(require('node:path').join(__dirname, '../index.html'), 'utf8');
function setup() {
  const w = new JSDOM(html, { runScripts: 'outside-only' }).window;
  w.eval(`const BASE_URL = ''; const escapeHtml = s => String(s);` + html.slice(html.indexOf('    let _contentItems ='), html.indexOf('    async function deleteContent(')).replaceAll('let _content', 'var _content'));
  w.eval(`_contentItems = [{id: 1, body: 'Nháp', images: [], profiles: [], tags: []}];
    _contentProfilesCache = [{key:'fb', name:'Profile', type:'facebook'}];
    _contentChannelsCache = {fbGroups:[{key:'group',name:'Nhóm'}],profileChannels:{fb:{fbGroups:['group']}}};`);
  return w;
}
test('Draft without profile has Đăng action opening review, without Dùng/direct posting', async () => {
  const w = setup();
  const row = w.renderContentRow({id:1,body:'Nháp',profiles:[]}, 1);
  assert.match(row, /openContentModal\(1, true\)/);
  assert.doesNotMatch(row, /useContent\(|postContentNow\(/);
  w.fetch = () => { throw Error('must not send'); };
  await w.openContentModal(1, true);
  assert.equal(w.document.getElementById('contentPostBtn').textContent, 'Đăng');
  await w.saveContent(true);
  assert.match(w.document.getElementById('contentModalError').textContent, /chọn tài khoản và nơi đăng/);
  await w.openContentModal(1);
  assert.equal(w.document.getElementById('contentSaveBtn').textContent, 'Lưu');
  w.close();
});
test('Review saves edited text before posting and uses selected account for group only', async () => {
  const w = setup();
  await w.openContentModal(1, true);
  w.document.getElementById('contentAccountSelect').value = 'fb';
  w._renderDestinationCheckboxes('fb', ['group']);
  w.document.getElementById('contentBodyInput').value = 'Đã chỉnh sửa';
  const requests = [];
  w.fetch = async (url, opts) => {
    requests.push({url, opts});
    return {ok:true, json:async () => ({})};
  };
  w.loadContents = async () => w.eval(`_contentItems = [{id:1,body:'Đã chỉnh sửa',images:[],profiles:['group']}];`);
  w.confirm = () => true;
  w.alert = () => {};
  await w.saveContent(true);
  assert.equal(requests[0].opts.method, 'PUT');
  assert.equal(requests[0].opts.body.get('body'), 'Đã chỉnh sửa');
  assert.equal(requests.length, 2);
  assert.equal(requests[1].url, '/api/post');
  assert.equal(requests[1].opts.body.get('profile'), 'fb');
  assert.equal(requests[1].opts.body.get('target'), 'group');
  assert.equal(requests[1].opts.body.get('message'), 'Đã chỉnh sửa');
  w.close();
});

test('Mở từ Lấy deal thì chọn sẵn tài khoản và nơi đăng; bản nháp đã lưu nơi đăng thì giữ nguyên', async () => {
  const w = setup();
  const checked = () => [...w.document.querySelectorAll('input[name="contentDest"]:checked')].map(i => i.value);
  const sel = w.document.getElementById('contentAccountSelect');
  await w.openContentModal(1, true, { account: 'fb', keys: ['group'] });
  assert.equal(sel.value, 'fb');
  assert.equal(sel.dataset.letter, 'P');
  assert.deepEqual(checked(), ['group']);
  await w.openContentModal(1, true, { account: 'da-xoa', keys: ['da-xoa'] });
  assert.equal(sel.value, '');
  assert.equal(sel.dataset.letter, undefined);
  w.eval(`_contentItems[0].profiles = ['fb'];`);
  await w.openContentModal(1, true, { account: 'fb', keys: ['group'] });
  assert.deepEqual(checked(), ['fb']);
  w.close();
});

test('Popup Đăng bài: thẻ nơi đăng, gộp cả phân loại, bấm × để bỏ, đổi tài khoản thì mở danh sách', async () => {
  const w = setup();
  const $ = id => w.document.getElementById(id);
  const tags = () => [...w.document.querySelectorAll('#contentDestTags .cm-tag > span')].map(e => e.textContent);
  const wait = () => new Promise(resolve => setTimeout(resolve, 5));
  w.eval(`_contentChannelsCache = { fbGroups: [{key:'g1',name:'A',category:'Test'},{key:'g2',name:'B',category:'Test'}], profileChannels: { fb: { fbGroups: ['g1','g2'] } } };`);
  await w.openContentModal(1, true);
  assert.equal($('contentDestDropBtn').disabled, true);
  assert.equal($('contentDestAvatar').textContent, '?');
  await w.openContentModal(1, true, { account: 'fb', keys: ['fb', 'g1'] });
  assert.equal($('contentDestAvatar').textContent, 'P');
  assert.deepEqual(tags(), ['Profile', 'A']);
  assert.equal($('contentDestDropPanel').style.display, 'none');
  w.toggleContentDestDrop(); // jsdom ở đây không chạy onclick trong HTML
  assert.equal($('contentDestDropPanel').style.display, 'block');
  const all = w.document.querySelector('.cm-dsec-all');
  all.checked = true;
  w._toggleContentDestSectionAll(all);
  assert.deepEqual(tags(), ['Profile', 'Test (2 nhóm)']);
  w.document.querySelectorAll('#contentDestTags button')[1].click();
  assert.deepEqual(tags(), ['Profile']);
  assert.equal($('contentDestDropPanel').style.display, 'block');
  w.toggleContentDestDrop();
  assert.equal($('contentDestDropPanel').style.display, 'none');
  w._onContentAccountChange();
  await wait();
  assert.deepEqual(tags(), []);
  assert.equal($('contentDestDropPanel').style.display, 'block');
  // Bấm Đăng khi chưa chọn nơi đăng: báo lỗi và mở danh sách.
  w._setContentDestPanel(false);
  await w.saveContent(true);
  await wait();
  assert.equal($('contentModalError').style.display, 'block');
  assert.equal($('contentDestDropPanel').style.display, 'block');
  w.close();
});
