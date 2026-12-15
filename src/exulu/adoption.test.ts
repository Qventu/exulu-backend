import Knex from "knex";
import { statisticsSchema } from "@EE/schemas";
import { applyAccessControl } from "../graphql/utilities/access-control";
import { adoptionDay, recordAdoptionDay } from "./adoption";

const turn = {
  user: { id: 8, type: "user", role: { name: "internal" } },
  session: {project:"abc"}, agent: "assistant", guest: false, failed: false,
  request: {role:"user",parts:[{type:"file",filename:"private.pdf"}]},
  answer: {role:"assistant",parts:[
    {type:"text", text:"sensitive answer"},
    {type:"tool-context_search",state:"output-available",output:"private result"},
    {type:"tool-untrusted",state:"output-error"}
  ]},
} as unknown as Parameters<typeof adoptionDay>[0];
const today = new Date("2026-11-24T23:59:59Z");

test("daily metadata is deterministic, scoped to the authorized project and content-free",()=>{
  const row=adoptionDay(turn,today)!;
  expect(row).toMatchObject({createdAt:"2026-11-24", project:"abc",user:8,total:1});
  expect(JSON.parse(row.label)).toEqual(["assistant","chat","file","knowledge"]);
  expect(JSON.stringify(row)).not.toMatch(/sensitive|private|untrusted/);
  expect(adoptionDay(turn,today)).toEqual(row);
  expect(adoptionDay(turn,new Date(today.getTime()+1000))?.id).not.toEqual(row.id);
  expect(adoptionDay({...turn,session:{}},today)?.id).not.toEqual(row.id);
});

test.each([
  {guest:true}, {failed:true}, {session:{run:"r"}}, {session:{metadata:{channel:{}}}},
  {user:{id:5,type:"api"}}, {user:{id:3,via_companion:true}}, {user:{id:3,role:{name:"external"}}},
  {request:undefined},{answer:{role:"assistant",parts:[{type:"text",text:"   "}]}},
  {answer:{role:"assistant",parts:[...turn.answer.parts,{type:"tool-edit",state:"approval-requested",approval:{id:"a"}}]}},
])("skips non-qualifying input %#",override=>{
  expect(adoptionDay({...turn,...override} as typeof turn)).toBeNull();
});

test("observation failures are isolated from the answer",async()=>{
  const log=jest.spyOn(console,"error").mockImplementation(()=>{});
  try {
    await expect(recordAdoptionDay((()=>{throw Error("db");}) as unknown as Knex.Knex,turn)).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledTimes(1);
  } finally {log.mockRestore();}
});

test("generic tracking reads hide observations except for super admins",()=>{
  const db=Knex({client:"pg"});
  const query=(super_admin:boolean)=>applyAccessControl(statisticsSchema,db("tracking"),{...turn.user,super_admin}).toString();
  expect(query(false)).toContain("IS DISTINCT FROM 'imp_chat_day_v1'");
  expect(query(true)).not.toContain("IS DISTINCT FROM");
  expect(statisticsSchema.apiWrites).toBe("super_admin");
});
