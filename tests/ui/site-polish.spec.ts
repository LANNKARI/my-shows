import {test,expect,type Page} from '@playwright/test';
async function setup(page:Page,options:{failure?:boolean;delayed?:boolean}={}){
 let balance=100;const calls:unknown[]=[];
 await page.route('**/api/**',async route=>{
  const path=new URL(route.request().url()).pathname;
  if(path==='/api/auth/session')return route.fulfill({json:{user:{id:'polish-user',username:'alex'},expires:'2099-01-01'}});
  if(path==='/api/users/me')return route.fulfill({json:{id:'polish-user',username:'alex',email:'alex@example.test',name:'Алекс',bio:'',avatarUrl:null}});
  if(path==='/api/popcorn')return route.fulfill({json:{popcorn:balance,canClaimDaily:false,dailyStreak:3,nextStreak:4,streakRewards:{1:10,2:15,3:20,4:25,5:30,6:40,7:50},tasks:[]}});
  if(path==='/api/popcorn-history')return route.fulfill({json:{items:[],nextCursor:null}});
  if(path==='/api/promo-codes/redeem'){
    calls.push(route.request().postDataJSON());if(options.delayed)await new Promise(r=>setTimeout(r,400));
    if(options.failure)return route.fulfill({status:409,json:{error:'Вы уже активировали этот промокод.'}});
    balance+=100;return route.fulfill({json:{success:true,amount:100,balance}});
  }
  return route.fulfill({json:{}});
 });return calls;
}
for(const width of [320,390,1440])test(`promo activation updates balance and VK footer fits ${width}px`,async({page},testInfo)=>{
 await page.setViewportSize({width,height:1000});const calls=await setup(page);await page.goto('/rewards');
 const form=page.getByRole('form',{name:'Активация промокода'});await expect(form.getByRole('button',{name:'Активировать'})).toBeDisabled();await form.getByLabel('Промокод',{exact:true}).fill('DEMO_100');await form.getByRole('button',{name:'Активировать'}).click();
 await expect(page.locator('.promo-code-feedback')).toContainText('+100');await expect(page.locator('.theme-reward-balance')).toContainText('200');expect(calls).toEqual([{code:'DEMO_100'}]);
 const vk=page.getByRole('link',{name:'EpisyHub ВКонтакте — открыть сообщество'});await expect(vk).toHaveAttribute('href','https://vk.ru/episyhub');await expect(vk).toHaveAttribute('target','_blank');
 expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);await page.screenshot({path:testInfo.outputPath(`promo-${width}.png`),fullPage:true});
});
test('promo error preserves code and rapid submits send one activation',async({page})=>{
 const calls=await setup(page,{failure:true,delayed:true});await page.goto('/rewards');const input=page.getByLabel('Промокод',{exact:true});await input.fill('USED');const button=page.getByRole('button',{name:'Активировать',exact:true});await button.dblclick();await expect(page.locator('.promo-code-panel').getByRole('alert')).toContainText('уже активировали');await expect(input).toHaveValue('USED');expect(calls).toHaveLength(1);
});
test('settings offer a Russian file button and preserve native upload selection',async({page})=>{
 await setup(page);let uploaded=false;await page.route('**/api/upload',async route=>{uploaded=true;return route.fulfill({json:{url:'https://example.test/avatar.webp'}})});await page.goto('/settings');const button=page.getByRole('button',{name:'Выбрать изображение',exact:true});await expect(button).toBeVisible();const chooser=page.waitForEvent('filechooser');await button.click();await(await chooser).setFiles({name:'avatar.png',mimeType:'image/png',buffer:Buffer.from('image fixture')});await expect(page.getByText('avatar.png',{exact:true})).toBeVisible();await expect.poll(()=>uploaded).toBe(true);
});

for(const width of [390,1440]) test(`Doom promo unlocks a theme and restores it after reload at ${width}px`,async({page},info)=>{
  await setup(page);
  await page.setViewportSize({width,height:900});
  let theme:string|null=null;
  await page.route('**/api/site-theme',route=>route.fulfill({json:{theme}}));
  await page.route('**/api/promo-codes/redeem',route=>route.fulfill({json:{success:true,itemId:'theme-doom',balance:100,amount:0}}));
  await page.route('**/api/cosmetics',route=>{
    expect(route.request().postDataJSON()).toEqual({action:'equip',itemId:'theme-doom'});
    theme='theme-doom';
    return route.fulfill({json:{success:true}});
  });
  await page.goto('/rewards#promo-code');
  await page.locator('#promo-code').fill('DOOM2026');
  await page.getByRole('button',{name:'Активировать',exact:true}).click();
  await expect(page.locator('.promo-code-feedback')).toContainText('Доктор Дум');
  await page.getByRole('button',{name:'Применить тему'}).click();
  await expect(page.locator('html')).toHaveAttribute('data-site-theme','doom');
  await page.reload();
  await expect(page.locator('.rewards-page')).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-site-theme','doom');
  expect(await page.evaluate(()=>getComputedStyle(document.body,'::before').backgroundImage)).toContain('doom.svg');
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await page.evaluate(()=>window.scrollTo(0,0));
  await page.screenshot({path:info.outputPath('doom.png')});
});

test('Doom keeps the rewards layout aligned with the default theme', async ({page}) => {
  await setup(page);
  await page.goto('/rewards');
  await expect(page.locator('.theme-reward-balance')).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  for (const width of [390, 1024, 1440, 2048]) {
    await page.setViewportSize({width, height: 980});
    const layout = (theme: string) => page.evaluate(value => {
      document.documentElement.dataset.siteTheme = value;
      return Array.from(document.querySelectorAll('.rewards-page > *'), element => {
        const {x, y, width, height} = element.getBoundingClientRect();
        return {x, y, width, height};
      });
    }, theme);
    const original = await layout('dark');
    expect(await layout('doom')).toEqual(original);
    const balance = await page.locator('.theme-reward-balance').boundingBox();
    expect(Math.abs(balance!.x * 2 + balance!.width - width)).toBeLessThan(2);
  }
});

for (const width of [390, 1440]) test(`Doom background stays fixed across rewards navigation at ${width}px`, async ({page}) => {
  await setup(page);
  await page.setViewportSize({width, height: 800});
  await page.route('**/api/site-theme', route => route.fulfill({json:{theme:'theme-doom'}}));
  const background = () => page.evaluate(() => {
    const style = getComputedStyle(document.body, '::before');
    return { position: style.position, inset: style.inset, background: style.background };
  });
  await page.route('**/api/popcorn?action=get-quiz', route => route.fulfill({json:{limitReached:true, dailyUsed:10}}));
  await page.goto('/rewards/quiz');
  await expect(page.locator('html')).toHaveAttribute('data-site-theme','doom');
  const original = await background();
  expect(original.position).toBe('fixed');
  expect(original.background).toContain('doom.svg');
  await page.locator('main a[href="/rewards"]').first().click();
  await expect(page.locator('.rewards-page')).toBeVisible();
  expect(await background()).toEqual(original);
  await page.evaluate(() => window.scrollTo(0, 400));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  expect(await background()).toEqual(original);
});
