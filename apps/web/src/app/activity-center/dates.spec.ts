import { localDay, monthGrid } from './dates';
it('uses Tehran civil midnight',()=>{
 expect(localDay('2025-03-20T20:29:59Z')).toEqual([1403,12,30]);
 expect(localDay('2025-03-20T20:30:00Z')).toEqual([1404,1,1]);
});
it('renders Saturday first and handles Esfand leap years',()=>{
 expect(monthGrid(1404,1)).toEqual({offset:6,length:31});
 expect(monthGrid(1403,12).length).toBe(30);
 expect(monthGrid(1404,12).length).toBe(29);
 expect(monthGrid(1405,1).offset).toBe(0);
});
