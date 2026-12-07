"""Browser reale Chromium, GPS e orologio simulati, nessuna prova fisica."""
import datetime, json, pathlib, sys, time, urllib.parse, os
from zoneinfo import ZoneInfo
from playwright.sync_api import sync_playwright, expect
BASE=sys.argv[1]
OUT=pathlib.Path(sys.argv[2]); OUT.mkdir(parents=True,exist_ok=True)
STUB=(pathlib.Path(__file__).parent/'leaflet-stub.js').read_text()
now=int(time.time()//60*60000)
z=ZoneInfo('Europe/Rome')
def hm(t): return datetime.datetime.fromtimestamp(t/1000,z).strftime('%H:%M')
def day(t): return datetime.datetime.fromtimestamp(t/1000,z).strftime('%Y%m%d')
state={'now':now,'dep':now+5*60000,'arr':now+20*60000,'ride':None,'searches':[],'mode':'fresh','cancel':False,'tripCalls':0}
with sync_playwright() as pw:
    browser=pw.chromium.launch()
    ctx=browser.new_context(viewport={'width':360 if os.getenv('TESTO') else 390,'height':640 if os.getenv('TESTO') else 844},has_touch=True,permissions=['geolocation'],service_workers='block',timezone_id='Europe/Rome')
    ctx.add_init_script("""localStorage.setItem('tpl.guida',JSON.stringify({v:'v34',mappa:true,pannello:true}));
    window.gpsPoint={latitude:45.44,longitude:12.32,accuracy:15};window.gpsMode='ok';window.gpsPerm='granted';
    const fix=()=>({coords:window.gpsPoint,timestamp:Date.now()});
    const old=navigator.permissions.query.bind(navigator.permissions);
    navigator.permissions.query=(x)=>x.name==='geolocation'?Promise.resolve({state:window.gpsPerm,addEventListener(){}}):old(x);
    Object.defineProperty(navigator,'geolocation',{value:{
      watchPosition(ok,err){if(window.gpsPerm==='denied'){setTimeout(()=>err({code:1}),0);return -1;}setTimeout(()=>ok(fix()),0);return setInterval(()=>ok(fix()),12000)},
      clearWatch(id){clearInterval(id)},getCurrentPosition(ok,err){if(window.gpsPerm==='denied'){err({code:1});return;}setTimeout(()=>ok(fix()),window.gpsMode==='slow'?18000:50)}}});
    try{Object.defineProperty(Notification,'permission',{get:()=>'denied'});Notification.requestPermission=()=>Promise.resolve('denied')}catch(e){}
    """)
    if os.getenv('TESTO'):ctx.add_init_script("localStorage.setItem('tpl.testo','1.3');localStorage.setItem('theme','dark')")
    page=ctx.new_page()
    page.clock.install(time=datetime.datetime.fromtimestamp(now/1000,datetime.timezone.utc))
    errors=[];page.on('pageerror',lambda e: errors.append(str(e)))
    page.route('**/vendor/leaflet/leaflet.js',lambda r:r.fulfill(body=STUB,content_type='application/javascript'))
    page.route('**/vendor/leaflet/leaflet.css',lambda r:r.fulfill(body='',content_type='text/css'))
    page.route('https://tile.openstreetmap.org/**',lambda r:r.abort())
    def plan(route):
        data=route.fetch().json()
        if state['ride'] is not None:
            state['searches'].append(urllib.parse.parse_qs(urllib.parse.urlsplit(route.request.url).query))
            route.fulfill(json=data);return
        o=data['soluzioni'][0]
        t=next(t for t in o['tratte'] if t['tipo']=='mezzo')
        for key,sched,exp in [('da',now,state['dep']),('a',now+20*60000,state['arr'])]:
            t[key].update(sched=hm(sched),schedMs=sched,exp=hm(exp),expMs=exp,live=True,sourceAt=now,delay=(exp-sched)/60000)
        t['pos']=[0,1];t['giornoServizio']=day(now)
        state['ride']=t
        o.update(tratte=[t,{'tipo':'piedi','min':2,'sec':120,'estremo':'arrivo','da':t['a']}],parti=hm(state['dep']),arrivi=hm(state['arr']+120000),partiMs=state['dep'],arriviMs=state['arr']+120000,giornoPartenza=day(state['dep']),giornoArrivo=day(state['arr']),cambi=0,piedi=2,minuti=17,poi=[])
        data.update(soluzioni=[o],aggiornato=now,live=True)
        route.fulfill(json=data)
    def trip(route):
        if 'lite=1' not in route.request.url or state['ride'] is None: return route.continue_()
        t=state['ride'];state['tripCalls']+=1
        mode=state['mode']
        route.fulfill(json={'live':mode!='absent','detected':mode!='absent','sourceAt':state['now']-(600000 if mode=='stale' else 0),'serviceDate':day(now),'cancelled':state['cancel'],'stops':[dict(t['da'],state='upcoming',expMs=state['dep']),dict(t['a'],state='upcoming',expMs=state['arr'])]})
    page.route('**/api/percorso?*',plan)
    page.route('**/api/trip?*',trip)
    page.goto(BASE+'/?da=f:nav:5031&a=f:aut:6073')
    page.locator('.pp-top .pp-opt').click(timeout=60000)
    t=state['ride']; page.evaluate("(t)=>{gpsPoint={latitude:t.lat,longitude:t.lon,accuracy:15}}",t['da'])
    page.locator('.pp-go').click()
    expect(page.locator('.vg-now')).to_be_visible(timeout=15000)
    def advance(ms):
        while ms:
            step=min(ms,15000);state['now']+=step;page.clock.run_for(step);page.wait_for_timeout(200);ms-=step
    expect(page.locator('.vg-c')).to_have_attribute('data-when',str(state['dep']))
    expect(page.locator('.vg-s.end .vg-st')).to_have_text(hm(state['arr']+120000))
    page.screenshot(path=str(OUT/'01-previsione-iniziale.png'))
    state['arr']-=60000;advance(45000)
    expect(page.locator('.vg-s.end .vg-st')).to_have_text(hm(state['arr']+120000))
    page.screenshot(path=str(OUT/'02-arrivo-anticipato.png'))
    last=hm(state['arr']+120000)
    state['arr']+=60000;state['mode']='stale';advance(45000)
    expect(page.locator('.vg-s.end .vg-st')).to_have_text(last)
    expect(page.locator('.vg-s.off')).to_contain_text('Ultima stima')
    state['mode']='absent';advance(45000)
    expect(page.locator('.vg-s.end .vg-st')).to_have_text(last)
    page.screenshot(path=str(OUT/'02b-ultima-stima.png'))
    state['mode']='fresh';state['cancel']=True;advance(45000)
    expect(page.locator('.vg-s.end .vg-st')).to_have_text('Da ricalcolare')
    expect(page.locator('.vg-t')).to_contain_text('soppressa')
    page.screenshot(path=str(OUT/'02c-soppressione.png'))
    state['cancel']=False;advance(45000)
    page.evaluate("Object.defineProperty(document,'hidden',{configurable:true,get:()=>true});document.dispatchEvent(new Event('visibilitychange'))")
    page.wait_for_timeout(200);n=state['tripCalls'];advance(60000)
    assert state['tripCalls']==n,'nessuna richiesta live con app nascosta'
    page.evaluate("Object.defineProperty(document,'hidden',{configurable:true,get:()=>false});document.dispatchEvent(new Event('visibilitychange'))")
    advance(30000)
    assert state['tripCalls']>n,'aggiornamento alla riapertura'
    advance(max(0,state['dep']+150000-state['now']))
    if not page.locator('[data-vg-choice="waiting"]').count():
        page.locator('[data-vg-choice="ask"]').click()
    expect(page.locator('[data-vg-choice="waiting"]')).to_be_visible()
    page.screenshot(path=str(OUT/'03-conferma-salita.png'))
    for btn in page.locator('.vg-boarding button').all():
        box=btn.bounding_box();assert box and box['height']>=44 and box['x']>=0 and box['x']+box['width']<=page.viewport_size['width']+1,box
    page.locator('[data-vg-choice="waiting"]').click()
    expect(page.locator('.vg-t')).to_contain_text('In attesa')
    page.locator('[data-vg-choice="ask"]').click()
    journey=page.evaluate("JSON.parse(localStorage.getItem('tpl.viaggio')).viaggio")
    page.locator('[data-vg-choice="missed"]').click()
    advance(1000)
    expect(page.locator('.pp-notice').filter(has_text='Origine: La mia posizione')).to_be_visible(timeout=30000)
    assert page.evaluate("JSON.parse(localStorage.getItem('tpl.viaggio')).viaggio")==journey
    assert state['searches'], 'ricerca effettiva'
    page.screenshot(path=str(OUT/'04-ricalcolo-posizione.png'))
    page.locator('.vg-return').first.click()
    expect(page.locator('.vg-now')).to_be_visible()
    page.locator('.vg-gpscb').uncheck()
    page.locator('.vg-acts .vg-recalc').click()
    expect(page.locator('.vg-request')).to_contain_text('spenta')
    page.evaluate("gpsMode='slow'")
    page.locator('[data-vg-action="gps"]').click()
    page.locator('[data-vg-action="cancel"]').click()
    advance(20000)
    expect(page.locator('.vg-now')).to_be_visible()
    assert page.evaluate("JSON.parse(localStorage.getItem('tpl.viaggio')).viaggio")==journey
    page.locator('.vg-acts .vg-recalc').click()
    page.locator('[data-vg-action="gps"]').click()
    advance(13000)
    expect(page.locator('.vg-request')).to_contain_text('tempo scaduto')
    page.locator('[data-vg-action="cancel"]').click()
    page.locator('.vg-acts .vg-recalc').click()
    page.evaluate("gpsPerm='denied'")
    page.locator('[data-vg-action="gps"]').click()
    expect(page.locator('.vg-request')).to_contain_text('permesso negato')
    page.screenshot(path=str(OUT/'05-permesso-negato.png'))
    page.locator('[data-vg-action="stop"]').click()
    expect(page.locator('.pp-notice').filter(has_text='Origine:')).to_be_visible(timeout=30000)
    assert 'La mia posizione' not in page.locator('.pp-notice').filter(has_text='Origine:').inner_text()
    page.locator('.vg-return').first.click()
    assert not errors,errors
    page.goto(BASE+'/?apri=viaggio')
    expect(page.locator('.vg-now')).to_be_visible(timeout=15000)
    assert page.evaluate("JSON.parse(localStorage.getItem('tpl.viaggio')).viaggio")==journey
    expect(page.locator('.vg-t')).to_contain_text('Hai perso')
    page.screenshot(path=str(OUT/'06-ripresa-viaggio.png'))
    # Nuova corsa: salita confermata e ricalcolo a bordo.
    page.locator('.vg-end').click();page.locator('.vg-end').click()
    now=int(page.evaluate('Date.now()')//60000*60000)
    state.update(now=now,dep=now+5*60000,arr=now+20*60000,ride=None)
    page.goto(BASE+'/?da=f:nav:5031&a=f:aut:6073')
    page.locator('.pp-top .pp-opt').click(timeout=60000)
    t=state['ride'];page.evaluate("(t)=>{gpsPoint={latitude:t.lat,longitude:t.lon,accuracy:15}}",t['da'])
    page.locator('.pp-go').click()
    expect(page.locator('.vg-now')).to_be_visible(timeout=15000)
    advance(6*60000)
    if not page.locator('[data-vg-choice="boarded"]').count():page.locator('[data-vg-choice="ask"]').click()
    page.locator('[data-vg-choice="boarded"]').click()
    expect(page.locator('.vg-t')).to_contain_text('Sei sulla linea')
    page.locator('.vg-acts .vg-recalc').click()
    expect(page.locator('.vg-request')).to_contain_text('Sei a bordo')
    expect(page.locator('[data-vg-action="stop"]')).to_contain_text('Scendi a')
    page.screenshot(path=str(OUT/'07-ricerca-da-fermata-di-discesa.png'))
    page.locator('[data-vg-action="stop"]').click()
    expect(page.locator('.pp-notice').filter(has_text='Origine:')).to_contain_text('scendi prima',timeout=30000)
    assert state['searches'][-1].get('nonPrima')==[str(state['arr'])],state['searches'][-1]
    page.locator('.vg-return').first.click()
    state['arr']=state['now']+60000
    advance(120000)
    expect(page.locator('.vg-t')).to_contain_text('Sei sceso')
    page.locator('[data-vg-choice="still"]').first.click()
    expect(page.locator('.vg-t')).to_contain_text('Sei ancora a bordo')
    expect(page.locator('.vg-s.end .vg-st')).to_have_text('Da ricalcolare')
    page.screenshot(path=str(OUT/'08-discesa-mancata.png'))
    assert not errors,errors
    browser.close()
print('Browser: previsione, fonti, soppressione, secondo piano, salita, GPS, annullamento, timeout, discesa, ripresa; PASS')
