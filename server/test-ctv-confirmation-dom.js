const test = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { send } = require('./src/ctv/browser');
const image = {name:'photo.png',dataUrl:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1cAAAAASUVORK5CYII='};
for (const scenario of ['replaced', 'unchanged', 'missing image', 'wrong recipient', 'missing receipt', 'wrong text', 'outside receipt']) {
 test('first image send confirmation: ' + scenario, async () => {
  const browser = await chromium.launch({headless:true});
  try {
   const page = await browser.newPage();
   await page.route('https://www.facebook.com/**', route => route.fulfill({contentType:'text/html', body:`
    <main role="main"><h1>Khách</h1><div id="history" role="log"></div><div id="photos"></div>
    <input type="file" accept="image/*"><div contenteditable="true" role="textbox" data-lexical-editor="true" aria-label="Write to Khách"></div></main>
    <script>
    window.sends=0;
    const scenario=${JSON.stringify(scenario)};
    const main=document.querySelector('main'), box=main.querySelector('[contenteditable]');
    main.querySelector('input').onchange=e=>{const img=new Image(); img.src=URL.createObjectURL(e.target.files[0]);img.style='width:120px;height:120px';document.querySelector('#photos').append(img);};
    box.onkeydown=e=>{
     if(e.key!=='Enter')return;e.preventDefault();window.sends++;
     const bubble=document.createElement('div');bubble.setAttribute('role','presentation');
     const text=document.createElement('span');text.dir='auto';text.textContent=scenario==='wrong text'?'Other':box.innerText;bubble.append(text);box.innerText='';
     const img=document.querySelector('#photos img');if(scenario!=='missing image')bubble.append(img);else img.remove();
     if(scenario!=='missing receipt') {const receipt=document.createElement('span');receipt.textContent='Đã gửi 1 phút trước';(scenario==='outside receipt'?document.body:bubble).append(receipt);}
     document.querySelector('#history').append(bubble);
     if(scenario!=='unchanged'){const replacement=main.cloneNode(true);replacement.removeAttribute('data-xeko-recipient-chat');main.replaceWith(replacement);}
     if(scenario==='wrong recipient')history.replaceState({},'', '/messages/t/999');
    };
    </script>`}));
   const wait = page.waitForTimeout.bind(page); page.waitForTimeout = () => wait(10);
   let reserved=0;
   const result=await send(page,{url:'https://www.facebook.com/customer',recipientId:'123',name:'Khách'},'Hello',()=>reserved++,()=>false,[image]);
   assert.equal(result.state, ['replaced','unchanged'].includes(scenario)?'sent':'unconfirmed');
   assert.equal(reserved,1);assert.equal(await page.evaluate(()=>window.sends),1);
  } finally {await browser.close();}
 });
}
