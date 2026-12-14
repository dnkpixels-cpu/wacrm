import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { decrypt } from '@/lib/whatsapp/encryption'
export const runtime='nodejs'
export async function POST(request:Request){
 const expected=process.env.GOOGLE_SHEETS_CRON_SECRET
 if(!expected||request.headers.get('x-google-sheets-cron-secret')!==expected)return NextResponse.json({error:'Unauthorized'},{status:401})
 const db=supabaseAdmin()
 const {data:connections,error}=await db.from('google_sheet_connections').select('id,script_url,secret_encrypted').eq('enabled',true)
 if(error)return NextResponse.json({error:'Could not load connections.'},{status:500})
 const results=[]
 for(const c of connections??[]){try{
  const response=await fetch(c.script_url,{method:'POST',redirect:'follow',cache:'no-store',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'scheduledSync',connection_id:c.id,secret:decrypt(c.secret_encrypted)})})
  const result=await response.json().catch(()=>({}))
  const status=response.ok&&result.ok!==false?'success':'failed'
  await db.from('google_sheet_connections').update({last_sync_at:new Date().toISOString(),last_sync_status:status,last_sync_error:status==='success'?null:String(result.error||'Apps Script sync failed').slice(0,1000)}).eq('id',c.id)
  results.push({connectionId:c.id,status})
 }catch(e){const message=e instanceof Error?e.message:'Sync failed';await db.from('google_sheet_connections').update({last_sync_status:'failed',last_sync_error:message.slice(0,1000)}).eq('id',c.id);results.push({connectionId:c.id,status:'failed'})}}
 return NextResponse.json({ok:true,results})
}