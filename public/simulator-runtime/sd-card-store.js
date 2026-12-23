// IndexedDB 只保存已知的 SD object store，旧记录保留用于回滚和迁移。
export const CHUNK_BYTES=4*1024*1024;
export const MAX_BYTES=256*1024*1024;
const metaKey=key=>["panda-sd-meta-v2",key];
const chunkKey=(key,generation,index)=>["panda-sd-chunk-v2",key,generation,index];

export function validateSdImageBytes(value,expectedByteLength){
  const bytes=asUint8Array(value);
  if(!bytes || bytes.byteLength<1 || bytes.byteLength>MAX_BYTES)throw new Error("browser_sd_image_size_invalid");
  if(expectedByteLength!==undefined && (!Number.isSafeInteger(expectedByteLength) || expectedByteLength!==bytes.byteLength)){
    throw new Error("browser_sd_image_size_mismatch");
  }
  if(bytes.byteLength<512)throw new Error("browser_sd_fat_boot_sector_missing");
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  const bytesPerSector=view.getUint16(11,true);
  if(![512,1024,2048,4096].includes(bytesPerSector))throw new Error("browser_sd_fat_sector_size_invalid");
  if(bytes.byteLength%bytesPerSector!==0)throw new Error("browser_sd_fat_image_alignment_invalid");
  if(bytes[bytesPerSector-2]!==0x55 || bytes[bytesPerSector-1]!==0xaa)throw new Error("browser_sd_fat_signature_invalid");
  const sectorsPerCluster=bytes[13];
  if(!sectorsPerCluster || sectorsPerCluster>128 || (sectorsPerCluster&(sectorsPerCluster-1))!==0){
    throw new Error("browser_sd_fat_cluster_geometry_invalid");
  }
  const reservedSectors=view.getUint16(14,true);
  const fatCount=bytes[16];
  const rootEntryCount=view.getUint16(17,true);
  const totalSectors16=view.getUint16(19,true);
  const fatSectors16=view.getUint16(22,true);
  const totalSectors=totalSectors16 || view.getUint32(32,true);
  const fatSectors=fatSectors16 || view.getUint32(36,true);
  if(!reservedSectors || (fatCount!==1 && fatCount!==2) || !totalSectors || !fatSectors){
    throw new Error("browser_sd_fat_bpb_invalid");
  }
  const rootDirSectors=Math.ceil((rootEntryCount*32)/bytesPerSector);
  const reservedEnd=reservedSectors;
  const fatEnd=reservedEnd+fatCount*fatSectors;
  const dataStart=fatEnd+rootDirSectors;
  if(reservedEnd>totalSectors || fatEnd>totalSectors || dataStart>=totalSectors || totalSectors*bytesPerSector>bytes.byteLength){
    throw new Error("browser_sd_fat_regions_invalid");
  }
  const dataSectors=totalSectors-dataStart;
  const clusterCount=Math.floor(dataSectors/sectorsPerCluster);
  const fatType=clusterCount<4085?12:clusterCount<65525?16:32;
  const minimumFatBytes=fatType===12?Math.ceil(((clusterCount+2)*3)/2):(clusterCount+2)*(fatType===16?2:4);
  if(fatSectors*bytesPerSector<minimumFatBytes)throw new Error("browser_sd_fat_table_too_small");
  if(fatType===32){
    if(rootEntryCount!==0 || fatSectors16!==0)throw new Error("browser_sd_fat32_bpb_invalid");
    const rootCluster=view.getUint32(44,true);
    if(rootCluster<2 || rootCluster>clusterCount+1)throw new Error("browser_sd_fat32_root_invalid");
  }else if(rootEntryCount===0 || fatSectors16===0){
    throw new Error("browser_sd_fat16_bpb_invalid");
  }
  const fatOffset=reservedSectors*bytesPerSector;
  if(fatOffset+3>bytes.byteLength || bytes[fatOffset]!==bytes[21] || bytes[fatOffset+1]!==0xff || bytes[fatOffset+2]!==0xff){
    throw new Error("browser_sd_fat_table_invalid");
  }
  return {byteLength:bytes.byteLength,sectorSize:bytesPerSector,sectorsPerCluster,totalSectors,fatType};
}

function asUint8Array(value){
  if(value instanceof Uint8Array)return value;
  if(value instanceof ArrayBuffer)return new Uint8Array(value);
  if(ArrayBuffer.isView(value))return new Uint8Array(value.buffer,value.byteOffset,value.byteLength);
  return null;
}

const GENERATION=/^[a-z0-9-]{8,80}$/i;
const DIGEST=/^[0-9a-f]{64}$/;
function validMeta(value){
  if(!value || !Number.isSafeInteger(value.byteLength) || value.byteLength<1 || value.byteLength>MAX_BYTES ||
     value.chunkBytes!==CHUNK_BYTES || value.chunkCount!==Math.ceil(value.byteLength/CHUNK_BYTES))return false;
  if(value.format==="chunks-v2")return typeof value.generation==="string" && GENERATION.test(value.generation);
  // v3: every chunk names its own generation and SHA-256, so a save rewrites only changed chunks.
  return value.format==="chunks-v3" && Array.isArray(value.chunkGenerations) && Array.isArray(value.chunkDigests) &&
    value.chunkGenerations.length===value.chunkCount && value.chunkDigests.length===value.chunkCount &&
    value.chunkGenerations.every(g=>typeof g==="string" && GENERATION.test(g)) &&
    value.chunkDigests.every(d=>typeof d==="string" && DIGEST.test(d));
}
function chunkGeneration(meta,index){return meta.format==="chunks-v3"?meta.chunkGenerations[index]:meta.generation;}
async function chunkDigest(buffer){
  const digest=new Uint8Array(await crypto.subtle.digest("SHA-256",buffer));
  return Array.from(digest,b=>b.toString(16).padStart(2,"0")).join("");
}
function legacyValue(value){
  if(!value)return null;
  if(!(value.bytes instanceof ArrayBuffer) || value.bytes.byteLength<1 || value.bytes.byteLength>MAX_BYTES ||
      value.byteLength!==value.bytes.byteLength)throw new Error("browser_sd_legacy_record_invalid");
  return {templateFingerprint:value.templateFingerprint,byteLength:value.byteLength,bytes:new Uint8Array(value.bytes)};
}
export async function readSdImage(openDb,storeName,key){
  const db=await openDb();
  return new Promise((resolve,reject)=>{
    const tx=db.transaction(storeName,"readonly"),store=tx.objectStore(storeName);
    let current,legacy,loaded=0,result=null,failure=null;
    const fail=error=>{failure=error;try{tx.abort();}catch{db.close();reject(error);}};
    tx.oncomplete=()=>{db.close();resolve(result);};
    tx.onerror=tx.onabort=()=>{db.close();reject(failure||tx.error||new Error("browser_sd_read_failed"));};
    const received=()=>{
      if(++loaded!==2)return;
      try{
        if(!current || (legacy && Number(legacy.savedAt)>Number(current.savedAt))){result=legacyValue(legacy);return;}
        if(!validMeta(current))throw new Error("browser_sd_chunk_metadata_invalid");
        const bytes=new Uint8Array(current.byteLength);
        const readChunk=(index)=>{
          const req=store.get(chunkKey(key,chunkGeneration(current,index),index));
          req.onerror=()=>fail(req.error||new Error("browser_sd_chunk_read_failed"));
          req.onsuccess=()=>{
            const part=req.result,expected=Math.min(CHUNK_BYTES,current.byteLength-index*CHUNK_BYTES);
            if(!(part instanceof ArrayBuffer)||part.byteLength!==expected){fail(new Error("browser_sd_chunk_missing_or_invalid"));return;}
            bytes.set(new Uint8Array(part),index*CHUNK_BYTES);
            if(index+1===current.chunkCount) result={templateFingerprint:current.templateFingerprint,byteLength:current.byteLength,bytes};
            else readChunk(index+1);
          };
        };
        readChunk(0);
      }catch(error){fail(error);}
    };
    const modern=store.get(metaKey(key));modern.onerror=()=>fail(modern.error||new Error("browser_sd_metadata_read_failed"));modern.onsuccess=()=>{current=modern.result;received();};
    const older=store.get(key);older.onerror=()=>fail(older.error||new Error("browser_sd_legacy_read_failed"));older.onsuccess=()=>{legacy=older.result;received();};
  });
}

const sdImageWriteTails=new Map();

export async function writeSdImage(openDb,storeName,key,value){
  if(!(value.bytes instanceof Uint8Array)||value.bytes.byteLength<1||value.bytes.byteLength>MAX_BYTES||
     value.byteLength!==value.bytes.byteLength)throw new Error("browser_sd_write_size_invalid");
  // 所有写入入口都必须先通过同一份 FAT/大小校验，避免未来调用方绕过导入校验写入坏镜像。
  validateSdImageBytes(value.bytes,value.byteLength);
  const generation=crypto.randomUUID();
  const chunks=[];
  for(let offset=0;offset<value.bytes.length;offset+=CHUNK_BYTES)chunks.push(value.bytes.slice(offset,offset+CHUNK_BYTES).buffer);
  const db=await openDb();
  const identity=JSON.stringify([db.name,storeName,key]);
  db.close();
  const write=(sdImageWriteTails.get(identity)??Promise.resolve()).catch(()=>undefined)
    .then(()=>writeSdImageSnapshot(openDb,storeName,key,value,chunks,generation));
  sdImageWriteTails.set(identity,write);
  try{await write;}finally{if(sdImageWriteTails.get(identity)===write)sdImageWriteTails.delete(identity);}
}

async function writeSdImageSnapshot(openDb,storeName,key,value,chunks,generation){
  const runTransaction=async(mode,action)=>{
    const db=await openDb();
    return new Promise((resolve,reject)=>{
      const tx=db.transaction(storeName,mode),store=tx.objectStore(storeName);let failure=null,settled=false;
      const finish=(fn,value)=>{if(settled)return;settled=true;db.close();fn(value);};
      tx.oncomplete=()=>finish(resolve,undefined);
      tx.onerror=tx.onabort=()=>finish(reject,failure||tx.error||new Error("browser_sd_write_aborted"));
      try{action(store,tx);}catch(error){failure=error;try{tx.abort();}catch{finish(reject,error);}}
    });
  };
  const readMeta=async()=>{
    const db=await openDb();
    return new Promise((resolve,reject)=>{
      const tx=db.transaction(storeName,"readonly"),request=tx.objectStore(storeName).get(metaKey(key));
      let value;
      request.onsuccess=()=>{value=request.result;};
      request.onerror=()=>{try{tx.abort();}catch{};db.close();reject(request.error||new Error("browser_sd_metadata_read_failed"));};
      tx.oncomplete=()=>{db.close();resolve(value);};
      tx.onerror=tx.onabort=()=>{db.close();reject(tx.error||new Error("browser_sd_metadata_read_failed"));};
    });
  };
  const digests=await Promise.all(chunks.map(chunkDigest));
  while(true){
    const prior=await readMeta();
    if(prior && !validMeta(prior))throw new Error("browser_sd_chunk_metadata_invalid");
    // Only a v3 record of the same geometry carries digests; anything else is rewritten in full once.
    const reusable=prior && prior.format==="chunks-v3" && prior.chunkCount===chunks.length && prior.byteLength===value.byteLength;
    const chunkGenerations=chunks.map((_,index)=>reusable && prior.chunkDigests[index]===digests[index]?prior.chunkGenerations[index]:generation);
    // 每个变化的大 chunk 独立提交；新 meta 最后提交，旧快照始终可读。未变化的 chunk 不重写。
    for(let index=0;index<chunks.length;index++){
      if(chunkGenerations[index]===generation)await runTransaction("readwrite",store=>store.put(chunks[index],chunkKey(key,generation,index)));
    }
    let metadataChanged=false;
    await runTransaction("readwrite",store=>{
      const request=store.get(metaKey(key));
      request.onsuccess=()=>{
        if(JSON.stringify(request.result)!==JSON.stringify(prior)){metadataChanged=true;return;}
        store.put({format:"chunks-v3",chunkBytes:CHUNK_BYTES,chunkCount:chunks.length,chunkGenerations,chunkDigests:digests,
          byteLength:value.byteLength,templateFingerprint:value.templateFingerprint,savedAt:value.savedAt??Date.now()},metaKey(key));
      };
    });
    if(metadataChanged){
      for(let index=0;index<chunks.length;index++){
        if(chunkGenerations[index]!==generation)continue;
        try{await runTransaction("readwrite",store=>store.delete(chunkKey(key,generation,index)));}catch{}
      }
      continue;
    }
    // 清理被替换的旧 chunk 不影响新快照可读性；单个清理失败时保留旧孤儿块，下一次写入仍可重试。
    if(prior)for(let index=0;index<prior.chunkCount;index++){
      const old=chunkGeneration(prior,index);
      if(chunkGenerations[index]===old)continue;
      try{await runTransaction("readwrite",store=>store.delete(chunkKey(key,old,index)));}catch{}
    }
    return;
  }
}

export async function deleteSdImage(openDb,storeName,key){
  const probe=await openDb();
  const identity=JSON.stringify([probe.name,storeName,key]);
  probe.close();
  const remove=(sdImageWriteTails.get(identity)??Promise.resolve()).catch(()=>undefined).then(async()=>{
    const db=await openDb();
    return new Promise((resolve,reject)=>{
      const tx=db.transaction(storeName,"readwrite"),store=tx.objectStore(storeName);
      tx.oncomplete=()=>{db.close();resolve();};
      tx.onerror=tx.onabort=()=>{db.close();reject(tx.error||new Error("browser_sd_delete_failed"));};
      store.delete(key);
      store.delete(metaKey(key));
      const [prefix]=chunkKey(key,"",0);
      store.delete(IDBKeyRange.bound([prefix,key],[prefix,key,[]]));
    });
  });
  sdImageWriteTails.set(identity,remove);
  try{await remove;}finally{if(sdImageWriteTails.get(identity)===remove)sdImageWriteTails.delete(identity);}
}
