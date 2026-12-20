from PIL import Image,ImageDraw,ImageFont
font=ImageFont.truetype('/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf',22)
with open('timeline','w') as timeline:
 for name,seconds in [('main',1.5),('plugins',1.3),('second',2.3),('detail',1.8),('toggle',2),('done',3.4),('back',2)]:
  img=Image.new('RGB',(1400,1120),'#101621')
  draw=ImageDraw.Draw(img)
  for i,line in enumerate(open(name+'.txt').read().splitlines()[1:]):
   color='#dee6f4'
   if any(k in line for k in ['◆','●','Includes:']): color='#74dcee'
   if 'OFF' in line: color='#89ebaf'
   draw.text((28,22+27*i),line,font=font,fill=color)
  draw.line((825,30,825,1090),fill='#435264')
  for j,filename in enumerate(['before','after'] if name in ['done','back'] else ['before']):
   y=96+460*j
   draw.text((870,y-44), 'workspace.yaml  /  '+filename, font=font,fill='#74dcee')
   for i,line in enumerate(open(filename+'.yaml').read().splitlines()):
    draw.text((870,y+31*i),line,font=font,fill='#89ebaf' if i>6 and j else '#dee6f4')
  img.save(name+'.png')
  print(f"file '{name}.png'\nduration {seconds}",file=timeline)
 print("file 'back.png'",file=timeline)
