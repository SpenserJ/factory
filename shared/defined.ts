export function defined<T>(value: T): NonNullable<T> {
  if (value == null) throw new Error("Expected a value, received null or undefined");
  return value;
}
