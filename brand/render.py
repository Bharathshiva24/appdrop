from playwright.sync_api import sync_playwright
from PIL import Image
import pathlib
d = pathlib.Path('/home/claude/brand')
with sync_playwright() as p:
    b = p.chromium.launch(executable_path='/usr/bin/google-chrome')
    pg = b.new_page(viewport={'width':1200,'height':630})
    pg.goto((d/'og.html').as_uri()); pg.wait_for_timeout(300)
    pg.screenshot(path=str(d/'og.png'))
    pg = b.new_page(viewport={'width':512,'height':512})
    pg.goto((d/'icon.svg').as_uri()); pg.screenshot(path=str(d/'icon-512.png'))
    b.close()
img = Image.open(d/'icon-512.png').convert('RGB')
img.resize((180,180), Image.LANCZOS).save(d/'apple-touch-icon.png', optimize=True)
img.resize((192,192), Image.LANCZOS).save(d/'icon-192.png', optimize=True)
img.save(d/'icon-512.png', optimize=True)
img.save(d/'favicon.ico', sizes=[(16,16),(32,32),(48,48)])
Image.open(d/'og.png').convert('RGB').save(d/'og.png', optimize=True)
