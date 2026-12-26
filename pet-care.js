'use strict';
const fs=require('fs'),path=require('path');
const clamp=(n,a=0,b=100)=>Math.min(b,Math.max(a,Number(n)||0));
class PetCare {
  constructor(file,now=Date.now()){
    this.file=file;this.playing=false;this.present=false;this.error='';
    let saved;for(const f of [file,file+'.bak']){try{const x=JSON.parse(fs.readFileSync(f,'utf8'));if(x.version===1&&Number.isFinite(x.updatedAt)){saved=x;break;}}catch{}}
    this.s={version:1,bornAt:now,updatedAt:now,hunger:20,thirst:15,fatigue:15,mood:70,affection:0,listeningSeconds:0,interactionSeconds:0,resting:false,lastInteraction:0,cooldowns:{},...saved};
    for(const k of ['hunger','thirst','fatigue','mood'])this.s[k]=clamp(this.s[k]);
    for(const k of ['affection','listeningSeconds','interactionSeconds'])this.s[k]=clamp(this.s[k],0,1e9);
    this.s.cooldowns=this.s.cooldowns&&typeof this.s.cooldowns==='object'?this.s.cooldowns:{};
    this.advance(now,false);this.save();
  }
  advance(now=Date.now(),online=true){
    const s=this.s,seconds=Math.max(0,Math.min(online?120:8*3600,(now-s.updatedAt)/1000)),hours=seconds/3600;
    // A backwards clock does not replay rewards or move the accounting cursor.
    s.updatedAt=Math.max(s.updatedAt,now);
    s.hunger=clamp(s.hunger+hours*(s.resting?1:3));s.thirst=clamp(s.thirst+hours*(s.resting?2:4));
    s.fatigue=clamp(s.fatigue+hours*(s.resting?-25:5));
    if(online&&this.present&&!s.resting){
      if(this.playing){s.listeningSeconds+=seconds;s.affection+=hours;}
      const active=s.lastInteraction>0?Math.max(0,Math.min(seconds,(s.lastInteraction+5*60000-(now-seconds*1000))/1000)):0;
      s.interactionSeconds+=active;s.affection+=active/3600*2;
    }
    s.mood=clamp(s.mood+hours*(s.hunger>75||s.thirst>75?-2:this.playing&&online&&this.present?.4:-.3));
    return this.snapshot();
  }
  activity(playing,present,now=Date.now()){this.advance(now);this.playing=!!playing;this.present=!!present;return this.snapshot();}
  action(kind,now=Date.now()){
    this.advance(now);const s=this.s,allowed=['eat','drink','rest','wake','chat','pat'];
    if(!allowed.includes(kind))return {ok:false,error:'未知互动'};
    const cooldown=kind==='chat'?60000:kind==='rest'||kind==='wake'?1000:30000;
    if(now-(s.cooldowns[kind]??-Infinity)<cooldown)return {ok:false,error:'刚刚互动过，稍等一会儿',state:this.snapshot()};
    s.cooldowns[kind]=now;s.lastInteraction=now;
    if(kind==='eat'){if(s.hunger>=10){s.hunger=clamp(s.hunger-30);s.mood=clamp(s.mood+3);s.affection+=.3;}}
    if(kind==='drink'){if(s.thirst>=10){s.thirst=clamp(s.thirst-35);s.affection+=.2;}}
    if(kind==='rest')s.resting=true;if(kind==='wake')s.resting=false;
    if(kind==='chat'||kind==='pat'){s.affection+=kind==='chat'?.25:.1;s.mood=clamp(s.mood+1);}
    this.save();return {ok:!this.error,error:this.error,state:this.snapshot()};
  }
  snapshot(){
    const s=this.s,stages=[[600,'心有灵犀'],[250,'亲密伙伴'],[100,'知心朋友'],[30,'熟悉彼此'],[0,'初次相识']];
    const stage=stages.find(x=>s.affection>=x[0])[1];
    const status=s.resting?'休息中':s.thirst>70?'想喝水':s.hunger>70?'肚子饿了':s.fatigue>70?'犯困中':this.playing&&this.present?'陪你听歌':'陪伴中';
    return {...s,cooldowns:{...s.cooldowns},stage,status,saveError:this.error};
  }
  save(){try{fs.mkdirSync(path.dirname(this.file),{recursive:true});const data=JSON.stringify(this.s,null,2);fs.writeFileSync(this.file+'.tmp',data);fs.renameSync(this.file+'.tmp',this.file);fs.writeFileSync(this.file+'.bak',data);this.error='';}catch(e){this.error='养成存档写入失败：'+e.message;}return !this.error;}
  prompt(){const s=this.advance();return '【桌宠本地养成状态】'+JSON.stringify({hunger:Math.round(s.hunger),thirst:Math.round(s.thirst),fatigue:Math.round(s.fatigue),mood:Math.round(s.mood),affection:+s.affection.toFixed(2),relationship:s.stage,resting:s.resting,listeningMinutes:Math.floor(s.listeningSeconds/60),interactionMinutes:Math.floor(s.interactionSeconds/60)})+'。饥饿/口渴/困倦越高越需要照顾，心情越高越开心。根据状态和关系自然回应，勿每次报数字；关系慢慢发展，不可声称已修改养成数据或完成未执行的喂食。';}
}
module.exports={PetCare};
