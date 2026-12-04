/**
 * A field declared `decimal` over an existing column of another type (it was `number`, i.e.
 * real, before) is NOT exact. Init never changes a column's type, so it says so instead and
 * names the statement that does. Returns the warning text, or null when there is nothing to say.
 */
export const decimalColumnWarning = (
  declaredType: string,
  existingDataType: string | undefined | null,
  tableName: string,
  columnName: string,
): string | null => {
  if (declaredType !== "decimal") return null;
  if (!existingDataType || existingDataType === "numeric") return null;
  return (
    `[EXULU] WARNING: field '${columnName}' in table ${tableName} is declared decimal, but the existing ` +
    `column has type ${existingDataType}, so its values are NOT exact. Init never changes column types; ` +
    `run this yourself: ALTER TABLE "${tableName}" ALTER COLUMN "${columnName}" TYPE numeric(20,4);`
  );
};
