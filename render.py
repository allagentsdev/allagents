from PIL import Image,ImageDraw,ImageFont
font=ImageFont.truetype('/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf',20)
with open('timeline','w') as timeline:
 for name,seconds in [('cli',3),('checked',3),('main',1.6),('list',1.8),('details',3),('checking',1.6),('failure',2.6),('retry',1.5),('avail',3.5),('applying',2),('applied',3),('current',3),('back',1.3),('returned',1.5)]:
  img=Image.new('RGB',(1680,960),'#101621')
  draw=ImageDraw.Draw(img)
  for i,line in enumerate(open(name+'.txt').read().splitlines()):
   color='#dee6f4'
   if any(k in line for k in ['◆','●','$','https://','Includes:','Revision:','Version:']): color='#74dcee'
   if any(k in line for k in ['Up to date','Update available','Updated','Check complete']): color='#89ebaf'
   if 'Check failed' in line: color='#ffbe85'
   draw.text((32,24+26*i),line,font=font,fill=color)
  img.save(name+'.png')
  print(f"file '{name}.png'\nduration {seconds}",file=timeline)
 print("file 'returned.png'",file=timeline)
