# Verifica nel browser della PWA, anche con un fuso del dispositivo diverso.
import json, sys, pathlib
from datetime import datetime, timezone, timedelta
from zoneinfo import ZoneInfo
from playwright.sync_api import sync_playwright
base = sys.argv[1]
out = pathlib.Path(sys.argv[2]); out.mkdir(parents=True, exist_ok=True)
rome = ZoneInfo('Europe/Rome')
day = datetime.now(rome).replace(hour=0,minute=0,second=0,microsecond=0) + timedelta(days=1)
ms = lambda d: int(d.timestamp()*1000)
a = day + timedelta(hours=22)
b = day + timedelta(days=1,hours=5,minutes=30)
c = day + timedelta(days=2,hours=22)
d = day + timedelta(days=3,hours=5,minutes=30)
item = {'id':'notte-prova','source':'actv','title':'Prova finestre notturne','text':'Sospensione programmata in due notti separate.',
        'published':ms(day-timedelta(days=1)), 'from':ms(a),'to':ms(d),
        'giorni':[[ms(a),ms(b)],[ms(c),ms(d)]], 'dated':True,'lines':[],
        'stops':['nav:5031'],'stopNames':[{'n':'P.le Roma G','s':'nav'}],
        'effect':'no_service','effectLabel':'Sospeso','severity':'severe','ambito':'fermate','state':'upcoming'}
feed = {'updated':ms(datetime.now(timezone.utc)), 'stale':False,'errors':{},'items':[item]}
with sync_playwright() as p:
    browser=p.chromium.launch()
    for zone in ['Europe/Rome','America/New_York']:
        ctx=browser.new_context(viewport={'width':390,'height':844},has_touch=True,timezone_id=zone)
        ctx.add_init_script("localStorage.setItem('tpl.guida',JSON.stringify({v:'v34',mappa:true,pannello:true}));")
        ctx.route('**/api/avvisi*',lambda route:route.fulfill(body=json.dumps(feed),content_type='application/json'))
        ctx.route('**/*tile.openstreetmap.org/**',lambda route:route.abort())
        page=ctx.new_page()
        page.goto(base,wait_until='domcontentloaded')
        page.locator('#avvisi-btn').click(timeout=15000)
        page.get_by_text('Prova finestre notturne',exact=True).wait_for(timeout=15000)
        assert 'del giorno seguente' in page.locator('#avvisi-body').inner_text(), zone
        actual=page.evaluate("""async ({feed, times})=>{
          const A=await import('/js/avvisi.js'); A._setData(feed);
          return times.map(([fromMs,toMs])=>{
            const v=A.forJourney({lines:[],stops:['nav:5031'],fromMs,toMs});
            return [v.length,A.fermateSospese(v,[{id:'nav:5031',name:'P.le Roma G'}]).length];
          });
        }""", {'feed':feed,'times':[
            [ms(day+timedelta(hours=12)),ms(day+timedelta(hours=13))],
            [ms(a+timedelta(hours=1)),ms(a+timedelta(hours=2))],
            [ms(day+timedelta(days=1,hours=22)),ms(day+timedelta(days=1,hours=23))],
            [ms(c+timedelta(hours=1)),ms(c+timedelta(hours=2))]
        ]})
        assert actual==[[0,0],[1,1],[0,0],[1,1]], (zone,actual)
        page.screenshot(path=str(out/('finestre-'+zone.replace('/','-')+'.png')))
        print('OK',zone,'finestre, giorno escluso, avvisi del pianificatore e sospensione')
        ctx.close()
    browser.close()
