import {describe,expect,it} from 'vitest';
import type {ComparisonColumn,ComparisonConversion,ComparisonEngine,ComparisonMappingChoices} from '../src/shared/types/rowComparison';
import {conversionFor,conversionValue,sameConversion,compileConversion,comparisonKeyCodec} from '../src/shared/utils/comparisonConversion';
import {ComparisonError} from '../src/shared/utils/comparisonRows';
import {resolveMapping} from '../plugins/workbenches/data/src/main/io/comparisonMapping';

const col=(type:string,name='v',primaryKey=false):ComparisonColumn=>({name,primaryKey,type});
function rule(engine:ComparisonEngine,from:string,to:string) {
  const result=conversionFor(engine,col(from),col(to));
  if (!result) throw Error('missing rule '+from+' to '+to);
  return result;
}

describe('异构字段无损转换',()=>{
  it('方向、列、类型与引擎均须符合当前目录，每个异型配对都要明确选择',()=>{
    const descriptor=rule('sqlite','INTEGER','TEXT');
    const id=col('integer','id',true);
    const choices:ComparisonMappingChoices={kind:'mapping',engine:'sqlite',stamp:'now',
      left:[id,col('INTEGER')],right:[id,col('TEXT','t')]};
    const pair={left:'v',right:'t',conversion:descriptor};
    const resolve=(entry:unknown)=>resolveMapping({kind:'pairs',stamp:'now',key:'primary',
      pairs:[{left:'id',right:'id'},entry as typeof pair]},'primary',choices);
    expect(resolve(pair)?.get('v')).toBe('t');
    expect(sameConversion(descriptor,structuredClone(descriptor))).toBe(true);
    expect(sameConversion(undefined,undefined)).toBe(true);
    for (const invalid of [undefined,null,[],{},false,{...descriptor,kind:'text'},{...descriptor,engine:'mysql'},
      {...descriptor,from:'INT'},{...descriptor,to:'VARCHAR(40)'},{...descriptor,formula:'x'},{...descriptor,unsafe:true}]) {
      expect(sameConversion(descriptor,invalid as ComparisonConversion)).toBe(false);
      expect(()=>resolve({...pair,conversion:invalid})).toThrow(ComparisonError);
    }
    expect(()=>resolve({left:'v',right:'t'})).toThrow(ComparisonError);
    expect(()=>resolve({...pair,force:true})).toThrow(ComparisonError);
    expect(()=>resolveMapping({kind:'pairs',stamp:'now',key:'primary',pairs:[
      {left:'id',right:'id',conversion:descriptor},pair]},'primary',choices)).toThrow(ComparisonError);
  });
  it('不同精度仅允许同族普通列，拒绝时区、精度损失和伪造的转换描述',()=>{
    const mysql=rule('mysql','datetime(3)','datetime(6)');
    expect(mysql.kind).toBe('temporal');
    const calc=compileConversion(mysql);
    expect(calc.left('2024-02-29 23:59:59.012')).toBe('2024-02-29 23:59:59.012000');
    expect(calc.left(null)).toBeNull();
    expect(calc.right(null)).toBeNull();
    expect(()=>calc.right('2024-02-29 23:59:59.012')).toThrow(ComparisonError);
    expect(()=>compileConversion({...mysql,kind:'text'})).toThrow(ComparisonError);
    const pg=rule('postgresql','time(6) without time zone','time(3) without time zone');
    expect(conversionValue(pg,'12:30:00.12')).toBe('12:30:00.12');
    expect(()=>conversionValue(pg,'12:30:00.122001')).toThrow(ComparisonError);
    expect(conversionFor('mysql',col('time(3)','a',true),col('time(6)','b',true))).toBeUndefined();
    expect(conversionFor('mysql',col('timestamp(3)'),col('timestamp(6)'))).toBeUndefined();
    expect(conversionFor('postgresql',col('time(6) with time zone'),col('time(3) with time zone'))).toBeUndefined();
  });
  it('匹配键双向核对声明范围，保留复合键的其他分量和 64 位整数精度',()=>{
    const codec=(from:string,to:string)=>comparisonKeyCodec({kind:'pairs',key:'primary',stamp:'s',
      pairs:[{left:'shop',right:'store'},{left:'sku',right:'code',conversion:rule('mysql',from,to)}]},['shop','sku']);
    const {id,opposite}=codec('bigint unsigned','varchar(30)');
    const large='18446744073709551615';
    const left=id({shop:2,sku:large},'left');
    expect(id({store:2,code:large},'right',['store','code'])).toBe(left);
    expect(id({store:1,code:large},'right',['store','code'])).not.toBe(left);
    expect(opposite({shop:1,sku:'7'},'right')).toEqual({shop:1,sku:7});
    for (const sku of [null,'','  ','007','-0','18446744073709551616','-1',7])
      expect(()=>id({shop:1,sku},'right')).toThrow(ComparisonError);
    expect(()=>codec('tinyint','int').id({shop:1,sku:128},'right')).toThrow(ComparisonError);
    expect(()=>codec('varchar(2)','int').id({shop:1,sku:100},'right')).toThrow(ComparisonError);
    expect(()=>codec('decimal(4,1)','decimal(6,2)')).toThrow(ComparisonError);
  });
  it('不混用主键与普通列，不把近似数、日期、时间、定长文本、枚举、数组或未知声明直接转成文本',()=>{
    for (const engine of ['mysql','sqlite','postgresql'] as const) {
      expect(conversionFor(engine,col('int'),col('INT'))).toBeUndefined();
      expect(conversionFor(engine,col('int','id',true),col('bigint','id',true))?.kind).toBe('integer');
      expect(conversionFor(engine,col('int','id',true),col('bigint','id',false))).toBeUndefined();
      for (const t of ['real','float','double precision','date','timestamp(6)','bigint[]','char(2)','USER-DEFINED',
        'varchar(0)','numeric','decimal(7,9)','integer identity','int(2)','int unsigned extra','boolean','ARRAY',"enum('a')"]) {
        expect(conversionFor(engine,col(t),col('text'))).toBeUndefined();
      }
    }
    expect(conversionFor('sqlite',col('decimal(8,2)'),col('decimal(8,4)'))).toBeUndefined();
  });
  it('非规范数字文本、近似数、异常字符和溢出都阻断，不在错误里回显原值',()=>{
    const convert=compileConversion(rule('sqlite','TEXT','INTEGER'));
    expect(convert.left(null)).toBeNull();
    expect(convert.left('-32')).toBe(-32);
    expect(convert.left('0')).toBe(0);
    for(const v of ['','+1','-0','01',' 2','2 ','1\n','1.00','1e1','９','00100private','9007199254740992',
      5,NaN,true,undefined,{},'1\0','1\ufffd','1\ud800']){
      expect(()=>convert.left(v)).toThrow(ComparisonError);
      expect(()=>convert.left(v)).not.toThrow(/00100private/);
    }
    expect(()=>convert.right('5')).toThrow(ComparisonError);
    const text=compileConversion(rule('sqlite','INTEGER','TEXT'));
    expect(text.left(18)).toBe('18');
    expect(text.right('0018')).not.toBe(text.left(18));
    for(const invalid of ['3','03',2.1,Infinity,-0,Number.MAX_SAFE_INTEGER+1]) expect(()=>text.left(invalid)).toThrow();
  });
  it('大整数保留十进制精度，异构整数以相同数学值对比',()=>{
    const pg=compileConversion(rule('postgresql','smallint','bigint'));
    expect(pg.left(32767)).toBe(pg.right('32767'));
    expect(()=>pg.left(32768)).toThrow();
    expect(()=>pg.right('9223372036854775808')).toThrow();
    const mysql=rule('mysql','varchar(30)','bigint unsigned');
    expect(conversionValue(mysql,'18446744073709551615')).toBe('18446744073709551615');
    expect(()=>conversionValue(mysql,'18446744073709551616')).toThrow();
    expect(()=>conversionValue(mysql,'-1')).toThrow();
    expect(conversionValue(rule('postgresql','bigint','text'),'-9223372036854775808')).toBe('-9223372036854775808');
    const narrow=rule('mysql','int','tinyint unsigned');
    expect(conversionValue(narrow,255)).toBe(255);
    expect(()=>conversionValue(narrow,256)).toThrow();
    expect(()=>conversionValue(narrow,-1)).toThrow();
  });
  it('按 Unicode 码点和字节容量核对文本，空串和 NULL 保持不同',()=>{
    const spec=rule('postgresql','text','character varying(3)');
    for(const value of [null,'','A中😀','Ab ','000'])expect(conversionValue(spec,value)).toBe(value);
    for(const v of ['AAA ','😀😀😀😀','\udfff','\0','\ufffd'])expect(()=>conversionValue(spec,v)).toThrow();
    expect(()=>conversionValue(rule('mysql','text','tinytext'),'😀'.repeat(64))).toThrow();
    expect(()=>conversionValue(rule('sqlite','text','varchar(2)'),'abc')).toThrow();
  });
  it('定点数按十进制字符串校验，禁止舍入和超出声明位数',()=>{
    const m=rule('mysql','decimal(22,2)','decimal(24,4)');
    expect(conversionValue(m,'9007199254740993.01')).toBe('9007199254740993.0100');
    expect(conversionValue(m,'-0.12')).toBe('-0.1200');
    const pg=rule('postgresql','numeric(9,4)','numeric(5,2)');
    expect(conversionValue(pg,'999.9900')).toBe('999.99');
    for(const v of ['1000.0000','3.1401','2.1','-0.0000','0.0010','NaN','1e3',1.22]) expect(()=>conversionValue(pg,v)).toThrow();
    expect(conversionValue(rule('postgresql','numeric(4,3)','numeric(3,3)'),'0.120')).toBe('0.120');
    expect(()=>conversionValue(rule('mysql','decimal(4,2)','decimal(5,2) unsigned'),'-1.00')).toThrow();
  });
});
