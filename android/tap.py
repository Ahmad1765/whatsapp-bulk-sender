# Looks at and taps the phone connected with adb, by the words on its screen. Used for the check in DESIGN.md, section 8.
#   python android/tap.py see          python android/tap.py tap "Get code"
import os,subprocess,sys,re,time
ADB=os.path.join(os.environ.get('ANDROID_TOOLS') or os.path.expanduser('~/dev/android-toolchain'),'sdk','platform-tools','adb')
def dump():
    for _ in range(4):
        r=subprocess.run([ADB,'exec-out','uiautomator','dump','/dev/tty'],capture_output=True).stdout.decode('utf8','ignore')
        if '<node' in r: return [(m.group(1) or m.group(2), *map(int,m.group(3,4,5,6))) for m in re.finditer(r'text="([^"]*)"[^>]*?content-desc="([^"]*)"[^>]*?bounds="\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]"',r) if m.group(1) or m.group(2)]
        time.sleep(2)
    return []
if sys.argv[1]=='see':
    print(' | '.join(n[0] for n in dump())[:1500])
else:
    end=time.time()+float(sys.argv[3] if len(sys.argv)>3 else 20)
    while True:
        hit=[n for n in dump() if n[0].strip().lower()==sys.argv[2].lower()] or [n for n in dump() if sys.argv[2].lower() in n[0].lower()]
        if hit:
            _,a,b,c,d=hit[-1]; subprocess.run([ADB,'shell','input','tap',str((a+c)//2),str((b+d)//2)]); print('tapped',hit[-1][0]); break
        if time.time()>end: print('NOT FOUND',sys.argv[2]); break
        time.sleep(1)
