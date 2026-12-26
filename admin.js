const cfg=window.BRIGHT_MOMENTS_SUPABASE||{};
const $=id=>document.getElementById(id);
const show=(id,on)=>$(id).hidden=!on;
let client=null,photos=[],categories=[],selected=new Set(),viewSection="gallery",viewCategory=null,savingReorder=false;
const say=(id,message)=>$(id).textContent=message;
// Keep editor sessions across refreshes; expire after 24 hours with no owner activity.
const IDLE_DURATION_MS=24*60*60*1000;
const LAST_ACTIVITY_KEY='bright-moments-owner-last-activity-v1';
let currentAdminId=null,lastActivityWrite=0,logoutInProgress=false,recoveryMode=false;
let ordersRequestId=0,ordersPage=0;
const signInButton=$('signin').querySelector('button');
function showReadyPage(){document.body.dataset.authState='ready';}
let authRedirectType=(()=>{
 const hash=new URLSearchParams(location.hash.slice(1));
 const query=new URLSearchParams(location.search);
 const type=hash.get('type')||query.get('type');
 if(type==='recovery')return 'recovery';
 if(type==='invite')return 'invite';
 // OAuth/PKCE verification may return an authorization code.
 if(query.has('code'))return 'invite';
 return null;
})();
const isRecoveryRedirect=()=>authRedirectType!==null;
function readLastActivity(){
 try{
  const record=JSON.parse(localStorage.getItem(LAST_ACTIVITY_KEY)||'null');
  return record&&typeof record.userId==='string'&&Number.isFinite(record.at)?record:null;
 }catch{return null;}
}
function saveLastActivity(userId,when=Date.now()){
 const at=Number(when);
 try{localStorage.setItem(LAST_ACTIVITY_KEY,JSON.stringify({userId,at}));}
 catch(error){console.warn('Cannot persist editor activity locally',error);}
 lastActivityWrite=at;
}
function clearEditorAccess(){
 currentAdminId=null;
 setOwnerView(false);
 ordersPage=0;
 selected.clear();
 if(movingImages)endMoveMode();
 show('editor',false);
 show('login',true);
}
async function stopEditing(expired=false){
 if(logoutInProgress)return;
 logoutInProgress=true;
 clearEditorAccess();
 localStorage.removeItem(LAST_ACTIVITY_KEY);
 try{
  if(client){
   const {error}=await client.auth.signOut({scope:'local'});
   if(error)console.warn('Supabase sign-out did not finish:',error);
  }
 }catch(error){console.warn('Supabase sign-out error:',error)}
 finally{
  logoutInProgress=false;
  if(expired)say('message','Your session expired after 24 hours without activity. Please sign in again.');
 }
}
function idleCheck(){
 if(!currentAdminId)return false;
 const record=readLastActivity(),now=Date.now();
 if(!record||record.userId!==currentAdminId||record.at>now||now-record.at>=IDLE_DURATION_MS){
  void stopEditing(true);
  return false;
 }
 return true;
}
function recordUserActivity(){
 if(!idleCheck())return;
 if(Date.now()-lastActivityWrite>=15000)saveLastActivity(currentAdminId);
}
for(const eventName of ['pointerdown','pointermove','keydown','wheel','touchstart','scroll']){
 document.addEventListener(eventName,recordUserActivity,{passive:true});
}
setInterval(()=>{if(currentAdminId)idleCheck()},60000);
document.addEventListener('visibilitychange',()=>{if(!document.hidden&&currentAdminId)idleCheck()});
window.addEventListener('focus',()=>{if(currentAdminId)idleCheck()});
window.addEventListener('storage',event=>{
 if(event.key===LAST_ACTIVITY_KEY&&currentAdminId)idleCheck();
});
if(!cfg.url||!cfg.publishableKey){
 say('message','Setup pending: connect the Supabase project and add its public URL and publishable key to supabase-config.js.');
 signInButton.disabled=true;
 showReadyPage();
}else{
 client=supabase.createClient(cfg.url,cfg.publishableKey,{
  auth:{detectSessionInUrl:true,autoRefreshToken:true,persistSession:true,storageKey:'bright-moments-owner-session-v1'}
 });
 client.auth.onAuthStateChange(event=>{
  if(event==='PASSWORD_RECOVERY'){recoveryMode=true;recoverForm('recovery');}
  else if(event==='SIGNED_IN'&&authRedirectType==='invite'){recoverForm('invite');}
  else if(event==='SIGNED_OUT'){clearEditorAccess();}
 });
 if(!isRecoveryRedirect()){
  signInButton.disabled=true;
  restoreAdminSession().catch(error=>{
   console.warn('Could not restore editor session',error);
   say('message','Could not restore your session. Please sign in again.');
   clearEditorAccess();
  }).finally(()=>{signInButton.disabled=false;showReadyPage()});
 }else{
  // Password-reset redirects are handled by Supabase's recovery callback.
  setTimeout(()=>{if(document.body.dataset.authState==='checking'){
   showReadyPage();say('message','The password-reset link could not be verified. You can request a new one.');
  }},6000);
 }
}
async function restoreAdminSession(){
 let {data:{session},error}=await client.auth.getSession();
 if(error)throw error;
 // Upgrade a session created by the earlier editor without forcing another login.
 if(!session){
  try{
   const legacyKey='sb-'+new URL(cfg.url).hostname.split('.')[0]+'-auth-token';
   const old=JSON.parse(localStorage.getItem(legacyKey)||'null');
   if(old?.access_token&&old?.refresh_token){
    const {data,migrationError,error:upgradeError}=await client.auth.setSession({
     access_token:old.access_token,refresh_token:old.refresh_token
    });
    if(!migrationError&&!upgradeError&&data?.session){
     session=data.session;
     localStorage.removeItem(legacyKey);
    }
   }
  }catch(error){console.warn('Legacy editor session could not be restored',error);}
 }
 if(!session){
  localStorage.removeItem(LAST_ACTIVITY_KEY);
  clearEditorAccess();
  return;
 }
 const record=readLastActivity(),now=Date.now(),id=session.user.id;
 let lastUsed=record?.userId===id?record.at:null;
 if(lastUsed===null){
  // For existing users upgraded from the older login scheme, use the Auth
  // session's verified last sign-in time rather than discarding a live session.
  const signInAt=Date.parse(session.user.last_sign_in_at||'');
  const sessionStart=Number(session.created_at)*1000;
  const baseline=Number.isFinite(signInAt)?signInAt:sessionStart;
  if(Number.isFinite(baseline)&&baseline>0&&baseline<=now){
   lastUsed=baseline;
   saveLastActivity(id,baseline);
  }
 }
 if(lastUsed===null||lastUsed>now||now-lastUsed>=IDLE_DURATION_MS){
  await stopEditing(true);
  return;
 }
 currentAdminId=id;
 lastActivityWrite=lastUsed;
 await checkAuth();
}
async function checkAuth(){
 if(!currentAdminId||!idleCheck())return;
 const {data:{user},error:userError}=await client.auth.getUser();
 if(userError||!user||user.id!==currentAdminId){await stopEditing();return;}
 const result=await client.from('site_admins').select('user_id').eq('user_id',user.id).maybeSingle();
 if(result.error||!result.data){
  const {data:request}=await client.from('editor_access_requests').select('status').eq('user_id',user.id).maybeSingle();
  await stopEditing();
  if(request?.status==='pending')say('message','Your invitation was received, but editor access was not activated. Please contact the site owner.');
  else if(request?.status==='denied')say('message','Your editing access has been revoked.');
  else say('message','This account is not authorized to manage Bright Moments.');
  return;
 }
 if(!idleCheck())return;
 show('login',false);
 show('editor',true);
 await loadCategories();
 await loadPhotos();
 await loadAccessRequests();
 if(!startedExistingOptimization){
  startedExistingOptimization=true;
  void backfillExistingThumbnails();
 }
 cleanPendingStorageFiles().then(result=>{if(result.pending)say('status','Some previously deleted Supabase image files are awaiting cleanup. They will be retried.');}).catch(error=>console.warn('Could not retry pending storage cleanup',error));
}
$('signin').addEventListener('submit',async event=>{
 event.preventDefault();
 if(!client)return;
 signInButton.disabled=true;
 say('message','Signing in…');
 try{
  const {data,error}=await client.auth.signInWithPassword({
   email:$('email').value.trim(),password:$('password').value
  });
  if(error)throw error;
  if(!data.user)throw Error('No user returned from the sign-in request.');
  currentAdminId=data.user.id;
  saveLastActivity(currentAdminId);
  say('message','');
  await checkAuth();
 }catch(error){say('message','Could not sign in. Please check your credentials.');}
 finally{signInButton.disabled=false;}
});
$('forgot').addEventListener('click',async()=>{
if(!client)return;
const email=$('email').value.trim();
if(!email){say('message','Enter your account email first.');return;}
const {error}=await client.auth.resetPasswordForEmail(email,{redirectTo:location.origin+location.pathname});
say('message',error?error.message:'If this account exists, a password-reset email will be sent.');
});
function recoverForm(kind='recovery'){
 showReadyPage();
 show('login',true);
 show('editor',false);
 $('signin').hidden=true;
 $('forgot').hidden=true;
 const heading=$('login').querySelector('h2');
 if(heading)heading.textContent=kind==='invite'?'Create your Bright Moments password':'Reset your Bright Moments password';
 let form=$('recover');
 if(!form){
  form=document.createElement('form');
  form.id='recover';
  const label=document.createElement('label');
  label.textContent='New password (at least 12 characters)';
  const field=document.createElement('input');
  field.type='password';field.minLength=12;field.required=true;field.autocomplete='new-password';
  const button=document.createElement('button');
  button.type='submit';button.textContent='Set password';
  label.append(field);form.append(label,button);
  $('login').append(form);
  form.addEventListener('submit',async e=>{
   e.preventDefault();
   const button=form.querySelector('button');
   button.disabled=true;
   const password=form.querySelector('input').value;
   if(password.length<12){say('message','Please use a password of at least 12 characters.');button.disabled=false;return;}
   const {error}=await client.auth.updateUser({password});
   if(error){say('message',error.message);button.disabled=false;return;}
   form.remove();
   $('signin').hidden=false;
   $('forgot').hidden=false;
   if(heading)heading.textContent='Owner sign in';
   localStorage.removeItem(LAST_ACTIVITY_KEY);
   history.replaceState(null,'',location.pathname);
   authRedirectType=null;
   await client.auth.signOut({scope:'local'});
   clearEditorAccess();
   say('message','Password saved. Sign in with your email and new password.');
  });
 }
 say('message',kind==='invite'?'Invitation verified. Choose a password to activate your editor account.':'Choose a new password.');
}
$('logout').addEventListener('click',()=>{void stopEditing()});
const bucket='bright-moments-images';
function url(path){if(path.startsWith('github:'))return 'https://raw.githubusercontent.com/sdot61/bright-moments/main/'+path.slice(7).split('/').map(encodeURIComponent).join('/');return client.storage.from(bucket).getPublicUrl(path).data.publicUrl;}
async function loadPhotos(keepSelection=false){
const {data,error}=await client.from('gallery_images').select('*').order('sort_order',{ascending:true}).order('created_at',{ascending:true});
if(error){say('status',error.message);return;}
photos=data||[];if(!keepSelection)selected.clear();render();updateThumbnailStatus();
}
function render(){
const container=$('images');container.replaceChildren();
const shown=visiblePhotos();
for(const [index,p] of shown.entries()){
const article=document.createElement('article');article.className='item';article.dataset.photoId=p.id;article.tabIndex=0;article.setAttribute('role','button');article.setAttribute('aria-label','Select photo '+p.title);article.setAttribute('aria-pressed',String(selected.has(p.id)));if(selected.has(p.id))article.classList.add('selected');
const photo=document.createElement('div');photo.className='photo';
const img=document.createElement('img');img.src=url(p.thumbnail_path||p.file_path);img.alt=p.title;img.loading='lazy';img.decoding='async';img.draggable=false;
if(p.thumbnail_path)img.addEventListener('error',()=>{img.src=url(p.file_path);},{once:true});
const indicator=document.createElement('span');indicator.className='check';indicator.setAttribute('aria-hidden','true');indicator.textContent=selected.has(p.id)?'✓':'';
attachPhotoSelection(article,p.id);
const controls=document.createElement('div');
controls.className='photo-reorder-controls';
controls.setAttribute('role','group');
controls.setAttribute('aria-label','Reorder '+p.title);
const left=document.createElement('button');
left.type='button';left.className='photo-step-left';left.textContent='←';
left.setAttribute('aria-label','Move '+p.title+' one place left');
left.title='Move selected photos left';left.disabled=index===0;
left.addEventListener('click',event=>{event.stopPropagation();void stepPhoto(p.id,-1);});
const right=document.createElement('button');
right.type='button';right.className='photo-step-right';right.textContent='→';
right.setAttribute('aria-label','Move '+p.title+' one place right');
right.title='Move selected photos right';right.disabled=index===shown.length-1;
right.addEventListener('click',event=>{event.stopPropagation();void stepPhoto(p.id,1);});
controls.append(left,right);
photo.append(img,indicator,controls);
const title=document.createElement('h3');title.textContent=p.title;title.className='editable-photo-title';title.tabIndex=0;title.setAttribute('role','button');title.setAttribute('aria-label','Edit title: '+p.title);title.setAttribute('title','Edit title');title.addEventListener('click',event=>{event.stopPropagation();editPhotoTitle(title,p);});title.addEventListener('keydown',event=>{if(event.key==='Enter'||event.key===' '){event.preventDefault();event.stopPropagation();editPhotoTitle(title,p);}});
const meta=document.createElement('p');meta.textContent=p.section+' · '+(categories.find(c=>c.slug===p.category)?.label||p.category);
article.append(photo,title,meta);
if(p.section==='store'){
 const panel=document.createElement('div');panel.className='store-price-panel';
 panel.addEventListener('click',event=>event.stopPropagation());
 const priceLabel=document.createElement('label');priceLabel.textContent='Price (USD, including shipping)';
 const price=document.createElement('input');price.type='number';price.min='0.50';price.max='999999.99';
 price.step='0.01';price.inputMode='decimal';price.placeholder='Enter price';
 price.value=Number.isSafeInteger(p.price_cents)?(p.price_cents/100).toFixed(2):'';
 priceLabel.append(price);
 const save=document.createElement('button');save.type='button';save.textContent='Save price';
 price.addEventListener('input',()=>{save.textContent='Save price';save.classList.remove('saved');});
 save.addEventListener('click',async()=>{
  if(!currentAdminId||!idleCheck())return;
  const input=price.value.trim();
  const number=Number(input);
  const cents=input===''?null:Math.round(number*100);
  if(input!==''&&(!Number.isFinite(number)||!Number.isSafeInteger(cents)||
   cents<50||cents>99999999||Math.abs(cents/100-number)>0.001)){
   say('status','Enter a valid dollar amount of at least $0.50, or leave it blank.');
   return;
  }
  save.disabled=true;
  try{
   const changes={price_cents:cents,available:cents!==null};
   const {data,error}=await client.from('gallery_images').update(changes)
    .eq('id',p.id).select('id,price_cents,available').single();
   if(error)throw error;
   if(data.price_cents!==changes.price_cents||data.available!==changes.available)
    throw Error('The saved price could not be confirmed.');
   p.price_cents=data.price_cents;p.available=data.available;
   save.disabled=false;save.textContent='Saved';save.classList.add('saved');
   signalGalleryChange();
   say('status',p.title+' price and availability saved.');
  }catch(error){
   say('status','Could not save store price: '+error.message);
   save.disabled=false;
  }
 });
 panel.append(priceLabel,save);article.append(panel);
}
container.append(article);
}
if(!container.children.length)container.textContent='No photographs in this selection yet.';
updatePhotoSelectionControls();
}
function editPhotoTitle(heading,photo){
 if(heading.dataset.editing==='true')return;
 heading.dataset.editing='true';
 const original=photo.title;
 const input=document.createElement('input');
 input.type='text';input.className='photo-title-input';input.maxLength=160;
 input.required=true;input.value=original;input.setAttribute('aria-label','Photograph title');
 heading.replaceWith(input);
 input.focus();input.select();
 let finished=false;
 const restore=(name)=>{
  photo.title=name;
  heading.textContent=name;
  heading.setAttribute('aria-label','Edit title: '+name);
  delete heading.dataset.editing;
  input.replaceWith(heading);
 };
 const save=async()=>{
  if(finished)return;
  const name=input.value.trim();
  if(!name||name.length>160){say('status','Photo titles must be between 1 and 160 characters.');input.focus();return;}
  finished=true;input.disabled=true;
  if(name!==original){
   const {error}=await client.from('gallery_images').update({title:name}).eq('id',photo.id);
   if(error){finished=false;input.disabled=false;say('status','Could not save title: '+error.message);input.focus();return;}
   signalGalleryChange();
   say('status','Photograph title saved.');
  }
  restore(name);
 };
 input.addEventListener('keydown',event=>{
  event.stopPropagation();
  if(event.key==='Enter'){event.preventDefault();void save();}
  if(event.key==='Escape'){event.preventDefault();finished=true;restore(original);}
 });
 input.addEventListener('pointerdown',event=>event.stopPropagation());
 input.addEventListener('blur',()=>{if(!finished)void save()});
}
async function optimize(file){
const bitmap=await createImageBitmap(file);
const scale=Math.min(1,2200/Math.max(bitmap.width,bitmap.height));
const canvas=document.createElement('canvas');canvas.width=Math.round(bitmap.width*scale);canvas.height=Math.round(bitmap.height*scale);
const context=canvas.getContext('2d');context.fillStyle='#fff';context.fillRect(0,0,canvas.width,canvas.height);
context.drawImage(bitmap,0,0,canvas.width,canvas.height);bitmap.close();
return new Promise((resolve,reject)=>canvas.toBlob(b=>b?resolve(b):reject(Error('Image conversion failed')),'image/jpeg',.83));
}
async function makeThumbnail(blob){
 const bitmap=await createImageBitmap(blob);
 const scale=Math.min(1,900/Math.max(bitmap.width,bitmap.height));
 const canvas=document.createElement('canvas');
 canvas.width=Math.max(1,Math.round(bitmap.width*scale));canvas.height=Math.max(1,Math.round(bitmap.height*scale));
 const context=canvas.getContext('2d',{alpha:false});
 context.fillStyle='#fff';context.fillRect(0,0,canvas.width,canvas.height);
 context.drawImage(bitmap,0,0,canvas.width,canvas.height);
 bitmap.close();
 return new Promise((resolve,reject)=>canvas.toBlob(b=>b?resolve(b):reject(Error('Thumbnail conversion failed')),'image/jpeg',.72));
}
let optimizingExisting=false;
let startedExistingOptimization=false;
function updateThumbnailStatus(){
 const pending=photos.filter(p=>!p.thumbnail_path).length;
 const status=$('optimizeImagesStatus');
 const button=$('optimizeExisting');
 if(!status||!button)return;
 if(!optimizingExisting)status.textContent=pending?pending+' existing picture'+(pending===1?'':'s')+' still need optimized previews.':'All existing pictures have optimized previews.';
 button.hidden=!pending&&!optimizingExisting;
 button.disabled=optimizingExisting;
}
async function backfillExistingThumbnails(){
 if(optimizingExisting||!client||!currentAdminId||!idleCheck())return;
 const pending=photos.filter(p=>!p.thumbnail_path);
 if(!pending.length){updateThumbnailStatus();return;}
 optimizingExisting=true;updateThumbnailStatus();
 let converted=0,failed=0;
 const status=$('optimizeImagesStatus');
 for(const [index,p] of pending.entries()){
  if(!currentAdminId||!idleCheck()||document.hidden)break;
  status.textContent='Preparing fast thumbnails: '+(index+1)+' of '+pending.length+' (created '+converted+', skipped '+failed+').';
  try{
   const result=await fetch(url(p.file_path),{mode:'cors',cache:'force-cache'});
   if(!result.ok)throw Error('Source image returned '+result.status);
   const image=await result.blob();
   const thumbnail=await makeThumbnail(image);
   const path='thumbs/'+p.id+'.jpg';
   const upload=await client.storage.from(bucket).upload(path,thumbnail,{
    contentType:'image/jpeg',cacheControl:'31536000',upsert:true
   });
   if(upload.error)throw upload.error;
   const saved=await client.from('gallery_images')
    .update({thumbnail_path:path}).eq('id',p.id).is('thumbnail_path',null)
    .select('id,thumbnail_path').maybeSingle();
   if(saved.error)throw saved.error;
   p.thumbnail_path=path;
   converted++;
   if(converted%10===0)signalGalleryChange();
  }catch(error){failed++;console.warn('Preview generation skipped for '+p.title,error);}
 }
 optimizingExisting=false;
 if(converted)signalGalleryChange();
 render();updateThumbnailStatus();
 if(failed)status.textContent='Created '+converted+' thumbnails. '+failed+' could not be processed; click Retry to attempt them again.';
}
$('optimizeExisting').addEventListener('click',()=>{void backfillExistingThumbnails();});
const uploadForm=$('upload');
function updateUploadButtonState(){
 uploadForm.classList.toggle('has-files', $('files').files.length>0);
}
$('files').addEventListener('change',()=>{
 uploadForm.classList.remove('upload-complete');
 updateUploadButtonState();
});
updateUploadButtonState();
$('upload').addEventListener('submit',async e=>{
e.preventDefault();if(!client)return;
const files=Array.from($('files').files);
if(!files.length){say('status','Choose at least one photograph to upload.');return;}
say('status','Uploading '+files.length+' photograph(s)…');
// Assign the batch positions ahead of every existing photo in selection order.
const {data:topPhoto,error:orderError}=await client.from('gallery_images')
 .select('sort_order').order('sort_order',{ascending:true}).limit(1).maybeSingle();
if(orderError){say('status','Could not determine photo order: '+orderError.message);return;}
const firstOrder=Math.min(0,topPhoto?.sort_order??0)-files.length;
for(const [index,file] of files.entries()){try{
const blob=await optimize(file);
const thumbnail=await makeThumbnail(blob);
const id=crypto.randomUUID();
const path=id+'.jpg',thumbPath='thumbs/'+id+'.jpg';
const {error:uploadError}=await client.storage.from(bucket).upload(path,blob,{contentType:'image/jpeg',cacheControl:'31536000',upsert:false});
if(uploadError)throw uploadError;
const {error:thumbnailError}=await client.storage.from(bucket).upload(thumbPath,thumbnail,{contentType:'image/jpeg',cacheControl:'31536000',upsert:false});
if(thumbnailError){await client.storage.from(bucket).remove([path]);throw thumbnailError;}
const {error:dbError}=await client.from('gallery_images').insert({file_path:path,thumbnail_path:thumbPath,title:file.name.replace(/\.[^.]+$/,'').replace(/[_-]/g,' '),section:$('section').value,category:$('category').value,sort_order:firstOrder+index});
if(dbError){await client.storage.from(bucket).remove([path,thumbPath]);throw dbError;}signalGalleryChange();
}catch(error){say('status','Upload error: '+error.message);await loadPhotos();return;}}
say('status','Photographs uploaded.');$('files').value='';updateUploadButtonState();uploadForm.classList.add('upload-complete');await loadPhotos();
});

const GALLERY_CHANGE_KEY='bright-moments-gallery-updated-v1';
const galleryChannel=typeof BroadcastChannel==='function'?new BroadcastChannel('bright-moments-gallery'):null;
function signalGalleryChange(){
 try{
  galleryChannel?.postMessage({type:'gallery-changed'});
  localStorage.setItem(GALLERY_CHANGE_KEY,String(Date.now()));
 }catch(error){console.warn('Could not notify other open gallery tabs',error);}
}
// The DB trigger records storage files whenever their gallery entries are deleted.
// This keeps failed file cleanups recoverable on the next owner sign-in.
async function cleanPendingStorageFiles(){
 if(!client||!currentAdminId||!idleCheck())return {removed:0,pending:0};
 const {data,error}=await client.from('gallery_storage_cleanup')
  .select('file_path').order('queued_at',{ascending:true}).limit(500);
 if(error)throw error;
 const pending=(data||[]).map(p=>p.file_path);
 let removed=0,failed=0;
 for(let i=0;i<pending.length;i+=100){
  const batch=pending.slice(i,i+100);
  let lastError=null;
  for(let attempt=0;attempt<3;attempt++){
   const response=await client.storage.from(bucket).remove(batch);
   lastError=response.error;
   if(!lastError)break;
   if(attempt<2)await new Promise(resolve=>setTimeout(resolve,300*(attempt+1)));
  }
  if(lastError){failed+=batch.length;console.warn('Storage cleanup queued for retry',lastError);continue;}
  const {error:queueError}=await client.from('gallery_storage_cleanup')
   .delete().in('file_path',batch);
  if(queueError){failed+=batch.length;console.warn('Could not mark storage cleanup complete',queueError);}
  else removed+=batch.length;
 }
 return {removed,pending:failed};
}
let deletingPhotos=false;
async function removeSelected(){
 if(!client||!currentAdminId||!idleCheck()||deletingPhotos)return;
 const chosen=photos.filter(p=>selected.has(p.id));
 if(!chosen.length){say('status','Select one or more photographs first.');return;}
 if(!confirm('Permanently remove '+chosen.length+' selected photograph'+(chosen.length===1?'':'s')+' from Bright Moments?'))return;
 deletingPhotos=true;
 const deleteButton=$('delete');deleteButton.disabled=true;
 say('status','Deleting selected photographs…');
 try{
  const {data:deleted,error}=await client.from('gallery_images')
   .delete().in('id',chosen.map(p=>p.id)).select('id,file_path');
  if(error)throw error;
  const deletedRows=deleted||[];
  if(!deletedRows.length)throw Error('No photos were deleted. Please check your permissions.');
  // Change the editor immediately after the successful database deletion.
  const deletedIds=new Set(deletedRows.map(p=>p.id));
  photos=photos.filter(p=>!deletedIds.has(p.id));
  for(const id of deletedIds)selected.delete(id);
  render();
  signalGalleryChange();
  // GitHub-backed photos have no Supabase Storage object, only a metadata record.
  // Supabase-backed photos are queued by a database trigger for actual file deletion.
  let result;
  try{result=await cleanPendingStorageFiles();}
  catch(error){console.warn('Gallery file cleanup will be retried later',error);result={removed:0,pending:1};}
  if(result.pending){
   say('status',deletedRows.length+' photo(s) removed from the website. Supabase file cleanup is pending and will retry on the next editor sign-in.');
  }else{
   say('status',deletedRows.length+' photo(s) removed from the editor and public gallery.'+
    (result.removed?' '+result.removed+' Supabase file(s) permanently deleted.':''));
  }
 }catch(error){
  say('status','Deletion failed; photos have not been removed: '+error.message);
 }finally{
  deletingPhotos=false;
  deleteButton.disabled=false;
 }
}
$('delete').addEventListener('click',removeSelected);

function visiblePhotos(){
 return photos.filter(p=>p.section===viewSection&&p.category===viewCategory)
  .sort((a,b)=>a.sort_order-b.sort_order||a.created_at.localeCompare(b.created_at));
}


let movingImages=false;
let moveDestinationSection='gallery';
let moveNoticeTimer=null;
// Normal category colors are stored in Supabase; move mode has a distinct
// palette for each parent space, whether or not the photo starts there.
const moveSectionPalettes={
 gallery:['#b04e7c','#ba6875','#a85689','#bb675e','#9f588e','#bb755b','#a94d70'],
 store:['#35679a','#247e88','#4861a0','#327b72','#456f99','#37768e','#3f6595']
};
function sectionLabel(section){return section==='store'?'Store':'Gallery';}
function updateMoveNavigation(){
 const selectedSection=movingImages?moveDestinationSection:viewSection;
 document.querySelectorAll('.hero .primary [data-section]').forEach(button=>button.setAttribute('aria-selected',String(button.dataset.section===viewSection)));
 document.querySelectorAll('#miniSectionNav [data-move-section]').forEach(button=>{
  const active=button.dataset.moveSection===selectedSection;
  button.setAttribute('aria-pressed',String(active));
  button.setAttribute('aria-label',movingImages?
   'Move selected photos to '+sectionLabel(button.dataset.moveSection):
   'View '+sectionLabel(button.dataset.moveSection)+' photographs');
 });
 const nav=document.querySelector('#editor nav.secondary');
 nav.dataset.movePalette=movingImages?moveDestinationSection:'normal';
 nav.setAttribute('aria-label',movingImages?
  'Choose destination category in '+sectionLabel(moveDestinationSection):
  'Photo categories');
 nav.querySelectorAll('button[data-category]').forEach((button,index)=>{
  const entry=categories.find(c=>c.slug===button.dataset.category);
  if(!entry)return;
  const originalColor=/^#[0-9a-fA-F]{6}$/.test(entry.color)?entry.color:'#b6d6a0';
  const palette=moveSectionPalettes[moveDestinationSection];
  button.style.backgroundColor=movingImages?palette[index%palette.length]:originalColor;
  button.setAttribute('aria-selected',String(!movingImages&&button.dataset.category===viewCategory));
 });
 const hint=$('moveSectionInstruction');
 hint.hidden=!movingImages;
 if(movingImages)hint.textContent='Moving '+selected.size+' selected photo'+(selected.size===1?'':'s')+' to '+sectionLabel(moveDestinationSection)+': choose a colored category below, or switch Store / Gallery above.';
}
function endMoveMode(){
 movingImages=false;
 moveDestinationSection=viewSection;
 document.body.classList.remove('moving-images');
 $('moveImage').setAttribute('aria-pressed','false');
 updateMoveNavigation();
}
function showMoveRibbon(message){
 let banner=$('moveConfirmation');
 if(!banner){
  banner=document.createElement('div');
  banner.id='moveConfirmation';
  banner.setAttribute('role','status');
  banner.setAttribute('aria-live','polite');
  banner.hidden=true;
  document.body.append(banner);
 }
 banner.textContent=message;
 if(moveNoticeTimer)clearTimeout(moveNoticeTimer);
 banner.hidden=false;
 moveNoticeTimer=setTimeout(()=>{banner.hidden=true;moveNoticeTimer=null;},3000);
}
document.querySelectorAll('#miniSectionNav [data-move-section]').forEach(button=>{
 button.addEventListener('click',()=>{
  const section=button.dataset.moveSection;
  if(movingImages){
   moveDestinationSection=section;
   updateMoveNavigation();
   say('status','Moving '+selected.size+' selected photo'+(selected.size===1?'':'s')+' to '+sectionLabel(section)+'. Choose a category below.');
  }else{
   changeSection(section);
  }
 });
});
$('moveImage').addEventListener('click',()=>{
 if($('moveImage').disabled)return;
 if(movingImages){
  endMoveMode();
  say('status','Move canceled.');
  return;
 }
 if(!selected.size){say('status','Select one or more photos to move.');return;}
 movingImages=true;
 moveDestinationSection=viewSection;
 document.body.classList.add('moving-images');
 $('moveImage').setAttribute('aria-pressed','true');
 updateMoveNavigation();
 say('status','Choose Store or Gallery, then a destination category for '+selected.size+' selected photo'+(selected.size===1?'':'s')+'.');
});
async function moveToCategory(slug){
 if(!movingImages)return;
 const destination=categories.find(c=>c.slug===slug);
 if(!destination)return;
 const button=$('moveImage');
 if(button.disabled)return;
 const moveSection=moveDestinationSection;
 const original=new Map(photos.map(p=>[p.id,{category:p.category,section:p.section}]));
 const moveIds=visiblePhotos().map(p=>p.id).filter(id=>selected.has(id)).filter(id=>{
  const entry=original.get(id);
  return entry&&(entry.category!==slug||entry.section!==moveSection);
 });
 if(!moveIds.length){
  say('status','The selected photos are already in '+sectionLabel(moveSection)+' / '+destination.label+'. Choose another destination.');
  return;
 }
 const source=original.get(moveIds[0]);
 const originalCategory=categories.find(c=>c.slug===source.category)?.label||source.category;
 const message=moveIds.length+' photo'+(moveIds.length===1?'':'s')+' moved from '+sectionLabel(source.section)+' / '+originalCategory+
  ' to '+sectionLabel(moveSection)+' / '+destination.label+'.';
 button.disabled=true;
 let saved=false;
 try{
  // Update all selected photo destinations together.
  const fields={category:slug,section:moveSection};
  const {data:updated,error:updateError}=await client.from('gallery_images')
   .update(fields).in('id',moveIds).select('id,category,section');
  if(updateError)throw updateError;
  if(!updated||updated.length!==moveIds.length||
   updated.some(p=>p.category!==slug||p.section!==moveSection)||
   moveIds.some(id=>!updated.some(p=>p.id===id))){
   throw Error('The photo destination could not be confirmed.');
  }
  saved=true;
  const {data:verified,error:verifyError}=await client.from('gallery_images')
   .select('id,category,section').in('id',moveIds);
  if(verifyError)throw verifyError;
  if(!verified||verified.length!==moveIds.length||
   verified.some(p=>p.category!==slug||p.section!==moveSection)||
   moveIds.some(id=>!verified.some(p=>p.id===id))){
   throw Error('The saved photo location could not be verified.');
  }
  let reorderWarning='';
  // Place the transferred photos together at the start of their new section.
  if(source.section!==moveSection){
   try{
    const {data:destinationPhotos,error:listError}=await client.from('gallery_images')
     .select('id').eq('section',moveSection)
     .order('sort_order',{ascending:true}).order('created_at',{ascending:true});
    if(listError)throw listError;
    const transferred=new Set(moveIds);
    const targetOrder=[...moveIds,...(destinationPhotos||[]).map(p=>p.id).filter(id=>!transferred.has(id))];
    const {error:orderError}=await client.rpc('reorder_bright_moments_images',{image_ids:targetOrder});
    if(orderError)throw orderError;
   }catch(orderError){
    reorderWarning=' Photos transferred, but their order could not be saved: '+orderError.message;
   }
  }
  for(const photo of photos){
   if(moveIds.includes(photo.id)){
    photo.category=slug;
    photo.section=moveSection;
   }
  }
  selected.clear();
  endMoveMode();
  render();
  signalGalleryChange();
  await loadPhotos();
  showMoveRibbon(message);
  say('status',message+' Showing the original section and category.'+reorderWarning);
 }catch(error){
  say('status',(saved?'The move may have saved, but verification failed: ':'Could not move photo: ')+error.message);
  await loadPhotos(true);
 }finally{
  button.disabled=false;
 }
}
function selectCategoryTab(slug){
 if(movingImages){void moveToCategory(slug);return;}
 changeCategory(slug);
}
// Category tabs can be dragged, without changing the click-to-filter and photo-move actions.
let categoryTabDrag=null,categoryReorderSaving=false,suppressCategoryClickUntil=0;
function clearCategoryDragHighlights(){
 document.querySelectorAll('.secondary .tab-dragging,.secondary .tab-drop-target')
  .forEach(el=>el.classList.remove('tab-dragging','tab-drop-target'));
}
function categoryDropTarget(x,y){
 const element=document.elementFromPoint(x,y);
 const button=element?.closest('.secondary button[data-category]');
 return button||null;
}
function trackCategoryTabDrag(event){
 const drag=categoryTabDrag;
 if(!drag||event.pointerId!==drag.pointerId)return;
 if(!drag.moved&&Math.hypot(event.clientX-drag.x,event.clientY-drag.y)<8)return;
 if(!drag.moved){
  drag.moved=true;
  drag.button.classList.add('tab-dragging');
  document.body.classList.add('reordering-tabs');
 }
 if(event.cancelable)event.preventDefault();
 const target=categoryDropTarget(event.clientX,event.clientY);
 clearCategoryDragHighlights();
 drag.button.classList.add('tab-dragging');
 drag.target=target&&target!==drag.button?target:null;
 if(drag.target)drag.target.classList.add('tab-drop-target');
}
function finishCategoryTabDrag(event,cancel=false){
 const drag=categoryTabDrag;
 if(!drag||event.pointerId!==drag.pointerId)return;
 categoryTabDrag=null;
 document.removeEventListener('pointermove',trackCategoryTabDrag);
 document.removeEventListener('pointerup',finishCategoryTabDrag);
 document.removeEventListener('pointercancel',cancelCategoryTabDrag);
 clearCategoryDragHighlights();
 document.body.classList.remove('reordering-tabs');
 if(!drag.moved)return;
 // Some browsers emit a click after a completed pointer gesture.
 suppressCategoryClickUntil=Date.now()+400;
 if(cancel||movingImages)return;
 const target=categoryDropTarget(event.clientX,event.clientY)||drag.target;
 if(target&&target.dataset.category!==drag.slug){
  void saveCategoryTabOrder(drag.slug,target.dataset.category);
 }
}
function cancelCategoryTabDrag(event){finishCategoryTabDrag(event,true);}
function setupCategoryTabDragging(button){
 button.addEventListener('pointerdown',event=>{
  if(event.button!==0||event.isPrimary===false||categoryTabDrag||categoryReorderSaving||movingImages)return;
  categoryTabDrag={slug:button.dataset.category,button,pointerId:event.pointerId,x:event.clientX,y:event.clientY,moved:false,target:null};
  document.addEventListener('pointermove',trackCategoryTabDrag,{passive:false});
  document.addEventListener('pointerup',finishCategoryTabDrag);
  document.addEventListener('pointercancel',cancelCategoryTabDrag);
 });
 // Keyboard alternative for the same operation.
 button.addEventListener('keydown',event=>{
  if(!event.altKey||!['ArrowLeft','ArrowRight'].includes(event.key)||movingImages||categoryReorderSaving)return;
  event.preventDefault();
  const index=categories.findIndex(c=>c.slug===button.dataset.category);
  const neighbor=categories[index+(event.key==='ArrowLeft'?-1:1)];
  if(neighbor)void saveCategoryTabOrder(button.dataset.category,neighbor.slug);
 });
}
async function saveCategoryTabOrder(fromSlug,toSlug){
 if(categoryReorderSaving||movingImages||!currentAdminId||!idleCheck())return;
 const order=categories.map(c=>c.slug),source=order.indexOf(fromSlug),destination=order.indexOf(toSlug);
 if(source<0||destination<0||source===destination)return;
 order.splice(destination,0,...order.splice(source,1));
 categoryReorderSaving=true;
 say('tabMessage','Saving tab order…');
 try{
  const {error}=await client.rpc('reorder_bright_moments_categories',{category_slugs:order});
  if(error)throw error;
  await loadCategories();
  signalGalleryChange();
  say('tabMessage','Tab order saved. The public website will use the same order.');
 }catch(error){
  await loadCategories();
  say('tabMessage','Could not rearrange tabs: '+error.message);
 }finally{categoryReorderSaving=false;updateSelectedTabActions();}
}
function updateSelectedTabActions(){
 const active=categories.find(c=>c.slug===viewCategory);
 $('deleteTab').hidden=!active;
 $('deleteTab').disabled=categoryReorderSaving;
 $('deleteTab').setAttribute('aria-label',active?'Delete tab '+active.label:'Delete selected tab');
}
let pendingDeleteTab=null,categoryDeleteSaving=false;
$('deleteTab').addEventListener('click',async()=>{
 const current=categories.find(c=>c.slug===viewCategory);
 if(!current||categoryDeleteSaving||!currentAdminId||!idleCheck())return;
 if(movingImages)endMoveMode();
 // Open the confirmation popup immediately; no category is removed on this click.
 const pending={slug:current.slug,label:current.label,photoCount:null};
 pendingDeleteTab=pending;
 $('deleteTabTitle').textContent='Delete '+current.label+' tab?';
 $('deleteTabExplanation').textContent='Checking how many photos need to be moved…';
 $('deleteTabTransfer').hidden=true;
 const dropdown=$('deleteTabDestination');
 dropdown.replaceChildren();
 dropdown.required=false;
 $('confirmDeleteTab').disabled=true;
 $('confirmDeleteTab').textContent='Checking photos…';
 $('deleteTabError').textContent='';
 $('deleteTabDialog').showModal();
 const {count,error}=await client.from('gallery_images')
  .select('id',{head:true,count:'exact'}).eq('category',current.slug);
 if(pendingDeleteTab!==pending||!$('deleteTabDialog').open)return;
 if(error){
  $('deleteTabExplanation').textContent='Unable to check the photos in this tab.';
  $('deleteTabError').textContent='Please cancel and try again: '+error.message;
  return;
 }
 pending.photoCount=count??0;
 const choices=categories.filter(c=>c.slug!==current.slug);
 if(pending.photoCount>0){
  $('deleteTabExplanation').textContent='This tab contains '+pending.photoCount+' photo'+(pending.photoCount===1?'':'s')+
   '. Choose another tab to move '+(pending.photoCount===1?'it':'them')+' to before deleting this tab.';
  $('deleteTabTransfer').hidden=false;
  dropdown.required=true;
  const placeholder=document.createElement('option');
  placeholder.value='';
  placeholder.textContent='Choose destination tab…';
  placeholder.disabled=true;
  placeholder.selected=true;
  dropdown.add(placeholder);
  for(const choice of choices){
   const option=document.createElement('option');
   option.value=choice.slug;
   option.textContent=choice.label;
   dropdown.add(option);
  }
  $('confirmDeleteTab').textContent='Move photos and delete tab';
  if(!choices.length){
   $('deleteTabError').textContent='Create another tab first so these photos have somewhere to go.';
   return;
  }
 }else{
  $('deleteTabExplanation').textContent='This tab has no photos. You can delete it without moving anything.';
  $('confirmDeleteTab').textContent='Delete empty tab';
 }
 $('confirmDeleteTab').disabled=false;
});
$('cancelDeleteTab').addEventListener('click',()=>$('deleteTabDialog').close());
$('deleteTabDialog').addEventListener('close',()=>{
 if(!categoryDeleteSaving)pendingDeleteTab=null;
});
$('deleteTabForm').addEventListener('submit',async event=>{
 event.preventDefault();
 if(categoryDeleteSaving||!pendingDeleteTab||!currentAdminId||!idleCheck())return;
 const {slug,label,photoCount}=pendingDeleteTab;
 if(photoCount===null)return;
 const destination=photoCount>0?$('deleteTabDestination').value:null;
 if(photoCount>0&&(!destination||destination===slug||!categories.some(c=>c.slug===destination))){
  $('deleteTabError').textContent='Choose another tab for these photos before deleting.';
  $('deleteTabDestination').focus();
  return;
 }
 categoryDeleteSaving=true;
 const confirmButton=$('confirmDeleteTab');
 confirmButton.disabled=true;
 $('deleteTabError').textContent=photoCount>0?'Moving photos and deleting tab…':'Deleting empty tab…';
 const destinationName=categories.find(c=>c.slug===destination)?.label;
 try{
  // The database handles the photo move and category deletion together.
  const {data,error}=await client.rpc('delete_bright_moments_category',{
   category_slug:slug,move_photos_to:destination
  });
  if(error)throw error;
  pendingDeleteTab=null;
  $('deleteTabDialog').close();
  viewCategory=destination||null;
  selected.clear();
  await loadCategories();
  await loadPhotos();
  signalGalleryChange();
  const moved=Number(data)||0;
  say('tabMessage','Deleted '+label+'.'+(moved?' Moved '+moved+' photos to '+destinationName+'.':''));
 }catch(error){$('deleteTabError').textContent='Could not delete tab: '+error.message;}
 finally{categoryDeleteSaving=false;confirmButton.disabled=false;updateSelectedTabActions();}
});

const palette=['#f2a277','#c9b4dc','#e9a4a9','#f2d36b','#b6d6a0'];
function changeCategory(next){
 if(movingImages)endMoveMode();
 viewCategory=next;
 selected.clear();
 updateSelectedTabActions();
 updateMoveNavigation();
 render();
}
function changeSection(next){
 if(movingImages)endMoveMode();
 viewSection=next;
 selected.clear();
 document.querySelectorAll('[data-section]').forEach(b=>b.setAttribute('aria-selected',String(b.dataset.section===next)));
 updateMoveNavigation();
 render();
}
async function loadCategories(){
 const {data,error}=await client.from('gallery_categories').select('slug,label,color,sort_order').order('sort_order').order('label');
 if(error){say('tabMessage','Could not load tabs: '+error.message);return;}
 categories=data||[];
 const nav=document.querySelector('.secondary');
 nav.replaceChildren();
 const dropdown=$('category');const previous=dropdown.value;
 dropdown.replaceChildren();
 for(const c of categories){
  const option=document.createElement('option');option.value=c.slug;option.textContent=c.label;dropdown.add(option);
  const button=document.createElement('button');button.type='button';button.dataset.category=c.slug;button.textContent=c.label;
  button.style.backgroundColor=/^#[0-9a-fA-F]{6}$/.test(c.color)?c.color:'#b6d6a0';
  
  button.addEventListener('click',()=>{if(Date.now()>=suppressCategoryClickUntil)selectCategoryTab(c.slug);});
  setupCategoryTabDragging(button);
  nav.append(button);
 }
 if(categories.some(c=>c.slug===previous))dropdown.value=previous;
 if(!categories.some(c=>c.slug===viewCategory))viewCategory=categories[0]?.slug||null;
 updateMoveNavigation();
 updateSelectedTabActions();
}
$('createTab').addEventListener('submit',async e=>{
 e.preventDefault();
 const input=$('newTabName'),label=input.value.trim().replace(/\s+/g,' ');
 if(!label||label.length>40){say('tabMessage','Please enter a tab name of 1–40 characters.');return;}
 const slug=label.normalize('NFKD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'').slice(0,48).replace(/-$/,'');
 if(!slug){say('tabMessage','Please use a name containing letters or numbers.');return;}
 if(categories.some(c=>c.slug===slug||c.label.toLowerCase()===label.toLowerCase())){
  say('tabMessage','A tab with that name already exists.');return;
 }
 const button=$('createTab').querySelector('button');button.disabled=true;
 say('tabMessage','Creating the tab…');
 try{
  const order=categories.length?Math.max(...categories.map(c=>c.sort_order))+10:10;
  const color=palette[categories.length%palette.length];
  const {error}=await client.from('gallery_categories').insert({slug,label,sort_order:order,color});
  if(error)throw error;
  input.value='';
  signalGalleryChange();
  await loadCategories();
  $('category').value=slug;
  changeCategory(slug);
  say('tabMessage','Created '+label+'. The new tab is available in the public gallery and upload menu.');
 }catch(error){say('tabMessage','Could not create tab: '+error.message)}
 finally{button.disabled=false;}
});


// Clicking a photo toggles only that photo; arrow keys move the whole selection.
function selectedCanStep(direction,visible=visiblePhotos()){
 return visible.some((photo,index)=>{
  const adjacent=visible[index+direction];
  return selected.has(photo.id)&&adjacent&&!selected.has(adjacent.id);
 });
}
function updatePhotoSelectionControls(){
 const visible=visiblePhotos();
 const canLeft=selectedCanStep(-1,visible),canRight=selectedCanStep(1,visible);
 document.querySelectorAll('#images .item').forEach(article=>{
  const active=selected.has(article.dataset.photoId);
  article.classList.toggle('selected',active);
  article.setAttribute('aria-pressed',String(active));
  const check=article.querySelector('.check');
  if(check)check.textContent=active?'✓':'';
  const left=article.querySelector('.photo-step-left');
  const right=article.querySelector('.photo-step-right');
  if(left)left.disabled=!active||!canLeft||savingReorder;
  if(right)right.disabled=!active||!canRight||savingReorder;
  const caption=selected.size===1?'selected photo':selected.size+' selected photos';
  if(left)left.setAttribute('aria-label','Move '+caption+' left');
  if(right)right.setAttribute('aria-label','Move '+caption+' right');
 });
}
function toggleCellSelection(id){
 if(selected.has(id))selected.delete(id);
 else selected.add(id);
 updatePhotoSelectionControls();
 say('status',selected.size?
  selected.size+' photo'+(selected.size===1?'':'s')+' selected. Use arrows or choose Move Image / Delete selected.':
  'No photos selected.');
 if(movingImages)updateMoveNavigation();
}
// Clicking empty editor/background space clears all selected photographs.
document.addEventListener('click',event=>{
 if($('editor').hidden||!selected.size||savingReorder)return;
 const target=event.target;
 if(!(target instanceof Element))return;
 // Keep photo selection, buttons, form controls, links, and dialogs interactive.
 if(target.closest('#images .item,button,a,input,textarea,select,option,label,summary,dialog,[role="button"],[contenteditable="true"],.hero'))return;
 selected.clear();
 if(movingImages)endMoveMode();
 updatePhotoSelectionControls();
 say('status','No photos selected.');
});
function attachPhotoSelection(article,id){
 article.addEventListener('click',event=>{
  if(event.target.closest('.editable-photo-title,.photo-title-input,input,button'))return;
  if(!savingReorder)toggleCellSelection(id);
 });
 article.addEventListener('keydown',event=>{
  if(event.target!==article)return;
  if(event.key===' '||event.key==='Enter'){
   event.preventDefault();
   if(!savingReorder)toggleCellSelection(id);
  }
 });
}
document.addEventListener('keydown',event=>{
 if(event.defaultPrevented||event.altKey||event.ctrlKey||event.metaKey||event.shiftKey)return;
 if(event.key!=='ArrowLeft'&&event.key!=='ArrowRight')return;
 if($('editor').hidden||movingImages||savingReorder||!selected.size)return;
 const target=event.target;
 if(target?.closest?.('input,textarea,select,[contenteditable="true"],[role="textbox"],dialog,a'))return;
 if(target?.closest?.('button')&&!target?.closest?.('.photo-reorder-controls'))return;
 const direction=event.key==='ArrowLeft'?-1:1;
 if(!selectedCanStep(direction))return;
 event.preventDefault();
 stepPhotos(direction,selected.values().next().value);
});
function stepPhoto(id,direction){
 if(savingReorder||!selected.has(id))return;
 stepPhotos(direction,id);
}
async function stepPhotos(direction,focusedId){
 if(savingReorder||!selected.size||!selectedCanStep(direction))return;
 const visible=visiblePhotos(),rearranged=visible.slice();
 if(direction<0){
  for(let i=1;i<rearranged.length;i++){
   if(selected.has(rearranged[i].id)&&!selected.has(rearranged[i-1].id)){
    [rearranged[i-1],rearranged[i]]=[rearranged[i],rearranged[i-1]];
   }
  }
 }else{
  for(let i=rearranged.length-2;i>=0;i--){
   if(selected.has(rearranged[i].id)&&!selected.has(rearranged[i+1].id)){
    [rearranged[i],rearranged[i+1]]=[rearranged[i+1],rearranged[i]];
   }
  }
 }
 if(rearranged.every((p,index)=>p.id===visible[index].id))return;
 const full=photos.filter(p=>p.section===viewSection).slice()
  .sort((a,b)=>a.sort_order-b.sort_order||a.created_at.localeCompare(b.created_at));
 const visibleIds=new Set(visible.map(p=>p.id));
 let offset=0;
 const reorderedFull=full.map(p=>visibleIds.has(p.id)?rearranged[offset++]:p);
 savingReorder=true;
 updatePhotoSelectionControls();
 say('status','Saving the new photo order…');
 try{
  const {error}=await client.rpc('reorder_bright_moments_images',{image_ids:reorderedFull.map(p=>p.id)});
  if(error)throw error;
  signalGalleryChange();
  await loadPhotos(true);
  const focused=Array.from(document.querySelectorAll('#images .item'))
   .find(article=>article.dataset.photoId===focusedId);
  focused?.focus({preventScroll:true});
  say('status',selected.size+' photo'+(selected.size===1?'':'s')+' moved. Continue using the arrows to reorder.');
 }catch(error){
  say('status','Could not save photo order: '+error.message);
  await loadPhotos(true);
 }finally{
  savingReorder=false;
  updatePhotoSelectionControls();
 }
}

document.querySelectorAll('[data-section]').forEach(button=>{
 button.addEventListener('click',()=>{
  if($('editor').hidden){
   const destination=new URL('./',window.location.href);
   destination.searchParams.set('section',button.dataset.section);
   window.location.assign(destination.href);
   return;
  }
  changeSection(button.dataset.section);
 });
});



// Create a registration link on the server, after verifying the current editor
// account and its authorization. The link is only ever returned to this session.
$('makeSignupLink').addEventListener('click',async()=>{
 const button=$('makeSignupLink');
 if(!currentAdminId||!idleCheck()){
  say('accessMessage','Sign in as an approved editor to create a registration link.');
  return;
 }
 button.disabled=true;
 say('accessMessage','Creating a registration link…');
 try{
  const {data:{session},error:sessionError}=await client.auth.getSession();
  if(sessionError||!session?.access_token)throw Error('Your login expired. Please sign in again.');
  const response=await fetch(cfg.url+'/functions/v1/create-bright-moments-signup-link',{
   method:'POST',
   headers:{
    'Authorization':'Bearer '+session.access_token,
    'apikey':cfg.publishableKey,
    'Content-Type':'application/json'
   },
   body:'{}'
  });
  const result=await response.json().catch(()=>({}));
  if(!response.ok)throw Error(result.error||'Could not create the registration link.');
  if(typeof result.url!=='string'||!result.url.includes('/register.html#token='))throw Error('The server did not return a valid registration link.');
  const field=$('signupLink');
  field.value=result.url;
  $('signupLinkArea').hidden=false;
  const preview=$('registrationPreview');
  if(preview)preview.href=result.url;
  say('accessMessage','Link created. Copy it and send it to your client. It can be used once within seven days.');
  $('signupLinkArea').scrollIntoView({block:'nearest'});
  field.focus({preventScroll:true});
  field.select();
 }catch(error){
  console.error('Registration link creation failed',error);
  say('accessMessage','Unable to generate link: '+(error.message||'Please try again.'));
 }finally{
  button.disabled=false;
 }
});
$('copySignupLink').addEventListener('click',async()=>{
 const value=$('signupLink').value;
 if(!value)return;
 try{await navigator.clipboard.writeText(value);say('accessMessage','Registration link copied.');}
 catch(error){$('signupLink').focus();$('signupLink').select();say('accessMessage','Link selected; copy it from the field.');}
});
async function loadAccessRequests(){
 if(!currentAdminId||!idleCheck())return;
 const list=$('accountList');
 const {data,error}=await client.from('editor_access_requests')
  .select('user_id,email,status,registered_at').order('registered_at',{ascending:false});
 if(error){say('accessMessage','Unable to load registered accounts: '+error.message);return;}
 list.replaceChildren();
 const accounts=data||[];
 const head=$('registeredCount');
 if(head)head.textContent=accounts.length+' account'+(accounts.length===1?'':'s');
 for(const entry of accounts){
  const item=document.createElement('div');item.className='account-row';
  const detail=document.createElement('div');
  const email=document.createElement('div');email.className='account-row-email';email.textContent=entry.email;
  const status=document.createElement('div');status.className='account-status';status.textContent=entry.status==='approved'?'Editor access active':entry.status==='denied'?'Access revoked':'Account setup incomplete';
  detail.append(email,status);item.append(detail);
  const actions=document.createElement('div');actions.className='access-actions';
  if(entry.user_id!==currentAdminId){
   if(entry.status!=='approved'){
    const approve=document.createElement('button');approve.type='button';approve.textContent=entry.status==='denied'?'Restore access':'Enable access';
    approve.onclick=()=>reviewAccess(entry.user_id,true,approve);
    actions.append(approve);
   }
   if(entry.status!=='denied'){
    const deny=document.createElement('button');deny.type='button';deny.textContent=entry.status==='approved'?'Revoke access':'Deny';
    deny.onclick=()=>reviewAccess(entry.user_id,false,deny);
    actions.append(deny);
   }
  }
  item.append(actions);list.append(item);
 }
}
async function reviewAccess(id,allow,button){
 if(!currentAdminId||!idleCheck())return;
 button.disabled=true;
 say('accessMessage',allow?'Enabling editor access…':'Updating access…');
 try{
  const {error}=await client.rpc('review_bright_moments_editor',{target_user:id,approve:allow});
  if(error)throw error;
  say('accessMessage',allow?'Editor access enabled.':'Editor access revoked.');
  await loadAccessRequests();
 }catch(error){say('accessMessage','Could not update account: '+error.message);button.disabled=false;}
}
$('refreshAccounts').addEventListener('click',()=>{void loadAccessRequests()});

function setOwnerView(orders){
 const editor=$('editor');
 editor.classList.toggle('orders-open',orders);
 $('showPhotos').setAttribute('aria-pressed',String(!orders));
 $('showOrders').setAttribute('aria-pressed',String(orders));
 show('ordersPanel',orders);
 if(orders){void loadOrders(0);}
 else{ordersRequestId++;$('ordersList').replaceChildren();say('ordersStatus','');}
}
function orderText(tag,value,className){
 const node=document.createElement(tag);
 if(className)node.className=className;
 node.textContent=value;
 return node;
}
function orderMoney(cents,currency){
 if(cents==null||!Number.isFinite(Number(cents)))return 'Amount unavailable';
 try{return new Intl.NumberFormat('en-US',{style:'currency',currency:(currency||'usd').toUpperCase()}).format(Number(cents)/100)}
 catch{return String(Number(cents)/100)+' '+String(currency||'').toUpperCase()}
}
function orderDate(value){
 const date=new Date(value);
 return value&&Number.isFinite(date.getTime())?date.toLocaleString('en-US',{dateStyle:'medium',timeStyle:'short',timeZone:'America/New_York'})+' ET':'Date unavailable';
}
function renderOrder(order){
 const card=document.createElement('article');card.className='order-card';
 const heading=document.createElement('div');heading.className='order-heading';
 heading.append(orderText('h3',orderDate(order.paid_at||order.created_at)),orderText('strong',orderMoney(order.amount_total,order.currency)));
 card.append(heading,orderText('p','Payment: '+(order.status==='paid'?'Paid':String(order.status||'Unknown')),'order-detail'));
 const list=document.createElement('div');list.className='order-items';
 for(const item of Array.isArray(order.items)?order.items:[]){
  if(!item||typeof item!=='object')continue;
  const row=document.createElement('div');row.className='order-item';
  const photo=photos.find(p=>p.id===item.id);
  const path=photo?.thumbnail_path||photo?.file_path;
  if(path){
   const img=document.createElement('img');img.src=url(path);img.alt=item.title||'Purchased item';img.loading='lazy';img.referrerPolicy='no-referrer';
   img.addEventListener('error',()=>{if(photo?.file_path&&img.src!==url(photo.file_path))img.src=url(photo.file_path);else img.remove()});
   row.append(img);
  }
  const detail=document.createElement('div');
  detail.append(orderText('strong',item.title||'Item name unavailable'),orderText('div',orderMoney(item.price_cents,order.currency)));
  row.append(detail);list.append(row);
 }
 if(!list.childElementCount)list.append(orderText('p','No item details recorded.'));
 card.append(list);
 card.append(orderText('p','Customer: '+(order.customer_name||'Not recorded'),'order-detail'));
 card.append(orderText('p','Email: '+(order.customer_email||'Not recorded'),'order-detail'));
 const shipping=order.shipping_details;
 const address=shipping?.address;
 const addressLines=address&&typeof address==='object'?[shipping.name,address.line1,address.line2,[address.city,address.state,address.postal_code].filter(Boolean).join(', '),address.country].filter(Boolean):[];
 card.append(orderText('p','Shipping: '+(addressLines.length?addressLines.join(' · '):'No shipping address recorded'),'order-detail'));
 if(order.refund_status){
  card.append(orderText('p','Refund: '+order.refund_status+(order.refund_amount!=null?' · '+orderMoney(order.refund_amount,order.currency):''),'order-detail'));
 }
 if(order.status==='paid'&&!order.refund_status){
  const refund=document.createElement('button');refund.type='button';refund.className='order-refund';refund.textContent='Refund';
  refund.addEventListener('click',()=>{
   if(!window.confirm('Issue a FULL refund of '+orderMoney(order.amount_total,order.currency)+' to '+(order.customer_name||order.customer_email||'this customer')+' using the original payment method? This cannot normally be undone.'))return;
   void orderRefundAction(order,refund,'refund');
  });
  card.append(refund);
 }else if(order.refund_status&&order.refund_status!=='succeeded'){
  const check=document.createElement('button');check.type='button';check.className='order-refund-status';check.textContent='Check refund status';
  check.addEventListener('click',()=>void orderRefundAction(order,check,'status'));
  card.append(check);
 }
 return card;
}
async function orderRefundAction(order,button,action){
 if(!client||!currentAdminId||!idleCheck()||button.disabled)return;
 const userId=currentAdminId;
 button.disabled=true;
 say('ordersStatus',action==='refund'?'Submitting refund to Stripe…':'Checking refund status…');
 try{
  const {data:{session},error}=await client.auth.getSession();
  if(error||!session?.access_token||session.user.id!==userId||userId!==currentAdminId)throw Error('Sign in again.');
  const reply=await fetch(cfg.url+'/functions/v1/bright-moments-refund',{
   method:'POST',headers:{'Authorization':'Bearer '+session.access_token,'apikey':cfg.publishableKey,'Content-Type':'application/json'},
   body:JSON.stringify({order_id:order.id,action,confirm_amount:order.amount_total})
  });
  const result=await reply.json().catch(()=>({}));
  if(!reply.ok)throw Error(result.error||'Could not confirm refund status. Check Stripe before retrying.');
  if(userId!==currentAdminId||$('ordersPanel').hidden)return;
  await loadOrders(ordersPage);
  say('ordersStatus',result.status==='succeeded'?'Refund completed in Stripe.':'Stripe refund status: '+result.status+'. Check Stripe for details.');
 }catch(error){
  if(userId===currentAdminId&&!$('ordersPanel').hidden)say('ordersStatus',error.message||'Check Stripe before retrying.');
 }finally{button.disabled=false;}
}
async function loadOrders(page=0){
 if(!client||!currentAdminId||!idleCheck()||$('ordersPanel').hidden)return;
 const request=++ordersRequestId, userId=currentAdminId, size=50;
 $('ordersList').replaceChildren();
 say('ordersStatus','Loading orders…');
 $('ordersPrev').disabled=true;$('ordersNext').disabled=true;$('refreshOrders').disabled=true;
 try{
  const {data,error}=await client.from('store_orders').select('id,customer_email,customer_name,amount_total,currency,items,shipping_details,status,paid_at,created_at,refund_status,refund_amount,refund_requested_at').order('paid_at',{ascending:false,nullsFirst:false}).order('id',{ascending:false}).range(page*size,page*size+size);
  if(request!==ordersRequestId||userId!==currentAdminId||$('ordersPanel').hidden)return;
  if(error)throw error;
  const orders=(data||[]).slice(0,size);
  ordersPage=page;
  for(const order of orders)$('ordersList').append(renderOrder(order));
  say('ordersStatus',orders.length?('Orders '+(page*size+1)+'–'+(page*size+orders.length)):'No orders found.');
  $('ordersPrev').disabled=page===0;$('ordersNext').disabled=(data||[]).length<=size;
 }catch(error){
  if(request===ordersRequestId&&userId===currentAdminId)say('ordersStatus','Could not load orders: '+error.message);
 }finally{
  if(request===ordersRequestId)$('refreshOrders').disabled=false;
 }
}
$('showPhotos').addEventListener('click',()=>setOwnerView(false));
$('showOrders').addEventListener('click',()=>setOwnerView(true));
$('refreshOrders').addEventListener('click',()=>void loadOrders(ordersPage));
$('ordersPrev').addEventListener('click',()=>void loadOrders(Math.max(0,ordersPage-1)));
$('ordersNext').addEventListener('click',()=>void loadOrders(ordersPage+1));
