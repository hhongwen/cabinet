// Local fixture; never runs an actual model or touches a real session.
const mode = process.env.CABINET_METERING_FIXTURE;
const modes = {
  'cost-only': [{cost:0.012}],
  zero: [{cost:0, tokens:{total:0,input:0,output:0,reasoning:0,cache:{read:0,write:0}}}],
  partial: [
    {cost:0.1,tokens:{input:5,output:4,reasoning:0,cache:{read:1,write:0}}},
    {tokens:{input:7,reasoning:0,cache:{read:1,write:1}}}
  ],
  unknown: [{}]
};
process.stdin.resume();
process.stdin.on('end', () => {
  const steps = modes[mode] || [];
  for (let index = 0; index < steps.length; index++) {
    const reason = index === steps.length - 1 ? 'stop' : 'tool-calls';
    console.log(JSON.stringify({type:'step_finish', part:{reason,...steps[index]}}));
  }
});
