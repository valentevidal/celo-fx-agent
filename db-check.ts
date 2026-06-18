import { createClient } from '@supabase/supabase-js';

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://vkgowvuiezriytskyjdv.supabase.co';
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';

if (!SUPABASE_KEY) {
  console.error('Set SUPABASE_SERVICE_ROLE_KEY env var');
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

async function main() {
  console.log('=== Recent Claims (last 24h) ===');
  const { data: claims, error: claimsErr } = await supabase
    .from('claims')
    .select('*')
    .gte('created_at', Date.now() - 24 * 60 * 60 * 1000)
    .order('created_at', { ascending: false });
  
  if (claimsErr) {
    console.error('Claims error:', claimsErr.message);
  } else {
    console.log(JSON.stringify(claims, null, 2));
  }

  console.log('\n=== Recent Deposits (last 24h) ===');
  const { data: deposits, error: depositsErr } = await supabase
    .from('deposits')
    .select('*')
    .gte('detected_at', Date.now() - 24 * 60 * 60 * 1000)
    .order('detected_at', { ascending: false });
  
  if (depositsErr) {
    console.error('Deposits error:', depositsErr.message);
  } else {
    console.log(JSON.stringify(deposits, null, 2));
  }

  console.log('\n=== Pending Claims ===');
  const { data: pending, error: pendingErr } = await supabase
    .from('claims')
    .select('*')
    .eq('status', 'pending')
    .order('created_at', { ascending: false });
  
  if (pendingErr) {
    console.error('Pending error:', pendingErr.message);
  } else {
    console.log(JSON.stringify(pending, null, 2));
  }
}

main().catch(console.error);
