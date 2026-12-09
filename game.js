const c=document.getElementById('c'),x=c.getContext('2d');let t=0,tap=0;
function fit(){c.width=innerWidth;c.height=innerHeight}fit();addEventListener('resize',fit);
addEventListener('pointerdown',()=>tap++);
(function loop(){t+=.03;x.fillStyle='#111';x.fillRect(0,0,c.width,c.height);
x.fillStyle='#0f0';x.beginPath();x.arc(c.width/2+Math.cos(t)*80,c.height/2+Math.sin(t)*80,24,0,7);x.fill();
x.fillStyle='#fff';x.font='20px monospace';x.fillText('Hola desde KILN - toques: '+tap,20,40);requestAnimationFrame(loop)})();
