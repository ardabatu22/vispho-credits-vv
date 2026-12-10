/**
 * Bir tarihe takvim ayı ekler (UTC). Hedef ayda o gün yoksa ayın son gününe iner:
 * 31 Ocak + 1 ay = 28/29 Şubat. Yıllık planın aylık dağıtım günleri hep BAŞLANGIÇTAN
 * hesaplanır (başlangıç + k ay), bir öncekinden değil — yoksa 31'inde başlayan dönem
 * Şubat'tan sonra kalıcı olarak 28'ine kayardı.
 */
export function addMonths(date: Date, months: number): Date {
  const result = new Date(date.getTime());
  const day = result.getUTCDate();
  result.setUTCDate(1);
  result.setUTCMonth(result.getUTCMonth() + months);
  const lastDay = new Date(
    Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0),
  ).getUTCDate();
  result.setUTCDate(Math.min(day, lastDay));
  return result;
}
