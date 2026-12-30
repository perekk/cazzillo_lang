import os,subprocess,tempfile,time
from PIL import Image
root=os.path.abspath(os.path.join(os.path.dirname(__file__),"..",".."))
prg=os.path.join(root,"bench/wrapper-valentina/demo215_24x12.prg")
tmp=tempfile.mkdtemp();disp=":98";env=dict(os.environ,DISPLAY=disp)
xvfb=subprocess.Popen(["Xvfb",disp,"-screen","0","1024x768x24"],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
time.sleep(1)
vice=subprocess.Popen(["x64sc","-pal","-model","c64","-sounddev","dummy","-autostartprgmode","1","-autostart",prg,"-directory",os.environ["CAZZ_VICE_DIRECTORY"]],env=env,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
try:
 time.sleep(8)
 subprocess.run(["ffmpeg","-y","-loglevel","error","-f","x11grab","-video_size","1024x768","-framerate","50","-i",disp,"-frames:v","30",os.path.join(tmp,"f_%03d.png")],env=env,check=True)
finally:
 vice.terminate();xvfb.terminate()
im=Image.open(os.path.join(tmp,"f_015.png"))
im.crop((0,80,1024,680)).save(os.path.join(root,"bench/wrapper-valentina/demo215_24x12.png"))
print("saved")
