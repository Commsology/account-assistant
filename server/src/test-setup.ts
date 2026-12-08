// The access check refuses unlisted accounts. These are the accounts the route tests sign in from.
process.env.AA_ALLOWED_ACCOUNTS = 'acc,acc1,acct,a,other,ac/c1';
