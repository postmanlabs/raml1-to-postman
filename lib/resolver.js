const _ = require('lodash'),
  // Supported scalar types by RAML 1.0 Pre-processor
  scalarTypes = {
    string: '<string>',
    number: ['int', 'int8', 'int16', 'int32', 'int64', 'long', 'float', 'double'],
    integer: ['int', 'int8', 'int16', 'int32', 'int64', 'long', 'float', 'double'],
    boolean: '<boolean>',
    'date-only': '<date-only>',
    'time-only': '<time-only>',
    'datetime-only': '<datetime-only>',
    datetime: '<datetime>',
    file: '<file>',
    nil: 'null'
  },
  // Properties added by raml-1-parser that is not required in converted schema
  propertiesToOmit = ['__METADATA__', 'typePropertyKind', 'name', 'displayName', 'required'],
  stringFormatSamples = {
    date: '2024-01-01',
    time: '12:00:00',
    'date-time': '2024-01-01T12:00:00Z',
    email: 'user@example.com',
    uri: 'https://example.com',
    uuid: '00000000-0000-4000-8000-000000000000'
  };

/**
 * Picks a fixed number for a JSON Schema `integer` or `number` that satisfies its bounds and `multipleOf`.
 *
 * @param {Object} schema - JSON Schema of the number
 * @param {Boolean} isInteger - whether the number must be an integer
 *
 * @returns {Number} sample number
 */
function sampleNumber (schema, isInteger) {
  var value = isInteger ? 1 : 1.5,
    min = schema.minimum,
    max = schema.maximum,
    step = schema.multipleOf;

  // draft-04 makes `exclusiveMinimum`/`exclusiveMaximum` booleans, draft-06+ makes them the bound itself
  _.isNumber(schema.exclusiveMinimum) && (min = schema.exclusiveMinimum + 1);
  schema.exclusiveMinimum === true && _.isNumber(min) && (min += 1);
  _.isNumber(schema.exclusiveMaximum) && (max = schema.exclusiveMaximum - 1);
  schema.exclusiveMaximum === true && _.isNumber(max) && (max -= 1);

  _.isNumber(min) && value < min && (value = isInteger ? Math.ceil(min) : min);
  _.isNumber(max) && value > max && (value = isInteger ? Math.floor(max) : max);

  if (_.isNumber(step) && step > 0) {
    value = Math.ceil(value / step) * step;
    _.isNumber(max) && value > max && (value = Math.floor(max / step) * step);
    // Avoids float noise such as 0.30000000000000004 for a `multipleOf: 0.1`
    value = _.round(value, 10);
  }

  return value;
}

/**
 * Picks a fixed value of the right type for a JSON Schema scalar, so bodies are valid and the same on every run.
 *
 * @param {Object} schema - JSON Schema of the scalar
 *
 * @returns {*} sample value, or undefined when the schema is not a scalar
 */
function sampleValue (schema) {
  var type = _.isArray(schema.type) ? _.find(schema.type, (t) => { return t !== 'null'; }) : schema.type,
    value;

  if (_.isArray(schema.enum) && schema.enum.length) {
    return schema.enum[0];
  }

  switch (type) {
    case 'integer':
    case 'number':
      return sampleNumber(schema, type === 'integer');
    case 'boolean':
      return true;
    case 'string':
      if (stringFormatSamples[schema.format]) {
        return stringFormatSamples[schema.format];
      }
      value = 'string';
      _.isNumber(schema.minLength) && (value = _.padEnd(value, schema.minLength, 'string'));
      _.isNumber(schema.maxLength) && (value = value.slice(0, schema.maxLength));

      return value;
    default:
      return undefined;
  }
}

/**
 * Rewrites a JSON Schema for the bundled faker: `const` becomes `default`, `examples[0]` becomes `example`,
 * and every other scalar gets a fixed `default` of its type instead of a random value.
 *
 * @param {Object} schema - JSON Schema (or sub-schema)
 *
 * @returns {Object} Copy of the schema ready to be faked.
 */
function adaptJsonSchemaForFaker (schema) {
  if (!_.isPlainObject(schema)) {
    return schema;
  }
  schema = _.clone(schema);

  _.forEach(['properties', 'definitions'], (key) => {
    _.isPlainObject(schema[key]) && (schema[key] = _.mapValues(schema[key], adaptJsonSchemaForFaker));
  });
  schema.items && (schema.items = _.isArray(schema.items) ?
    _.map(schema.items, adaptJsonSchemaForFaker) : adaptJsonSchemaForFaker(schema.items));
  _.forEach(['allOf', 'anyOf', 'oneOf'], (key) => {
    _.isArray(schema[key]) && (schema[key] = _.map(schema[key], adaptJsonSchemaForFaker));
  });
  _.isPlainObject(schema.additionalProperties) &&
    (schema.additionalProperties = adaptJsonSchemaForFaker(schema.additionalProperties));

  // `const` is a rule rather than an example, so it must win in both Schema and Example mode
  if (!_.isUndefined(schema.const) && _.isUndefined(schema.default)) {
    schema.default = schema.const;
  }
  // The faker honours `example` only in Example mode, matching RAML types, but never reads `examples`
  if (_.isArray(schema.examples) && schema.examples.length && _.isUndefined(schema.example)) {
    schema.example = schema.examples[0];
  }
  // The faker prefers `example` over `default` in Example mode, so author-given examples still win there
  if (_.isUndefined(schema.default) && !_.isUndefined(sampleValue(schema))) {
    schema.default = sampleValue(schema);
  }
  // Pins the length the faker would otherwise pick at random; the faker's `maxItems` option caps it at 2 anyway
  if (schema.items) {
    schema.minItems = schema.maxItems = Math.min(2, _.isNumber(schema.maxItems) ? schema.maxItems : 2);
  }

  return schema;
}

module.exports = {

  /**
   * Resolves RAML types array.
   *
   * In RAML types spec:
   * | stands for OR
   * , stands for AND (Can be considered as different array elements)
   *
   * @param {Array} typeArray - RAML 1.0 types array
   *
   * @returns {Array} Union types resolved array.
   */
  resolveTypesArray: function (typeArray) {
    var resolvedType = [];

    // Here OR will be resolved into first type i.e Union type Dog | Cat will be treated as Dog for resolving schema.
    _.forEach(typeArray, (type) => {
      resolvedType.push(_.trim(_.split(type, '|', 1)[0]));
    });

    return resolvedType;
  },

  /**
   * Resolves Union type of RAML by adding properties of types present in union type
   *
   * @param {Object} schema - RAML schema of a type
   * @param {Array} types - Defined types in RAML spec.
   * @param {Integer} stack - counter which keeps a tab on nested schemas
   *
   * @returns {Object} Resolved object containig properties of types present in union
   */
  resolveUnion: function (schema, types, stack = 0) {
    // generate one object for each type
    let allTypes = schema.type.map((type) => {
        if (types[type]) {
          return this.resolveTypes(types[type], types, stack);
        }

        return this.resolveTypes(type, types, stack);
      }).filter((schema) => {
        return schema.type === 'object';
      }),

      // generated object with properties from union of all types which we return
      finalObject = {
        type: 'object',
        name: schema.name,
        required: schema.required || false,
        properties: {}
      },

      // set of properties which we've already handled, to avoid repitition
      handledProps = {},
      i,
      j;

    for (i = 0; i < allTypes.length; i++) {
      // go through all types, and add to finalObject if not in handledProps
      for (j in allTypes[i].properties) {
        if (allTypes[i].properties.hasOwnProperty(j) && !handledProps[j]) {
          handledProps[j] = true;
          finalObject.properties[j] = allTypes[i].properties[j];
        }
      }
    }

    return finalObject;
  },

  /**
   * Resolves references to types for a given schema.
   * @param {Object} schema RAML schema to resolve types.
   * @param {Array} types Defined types in RAML spec.
   * @param {Integer} stack counter which keeps a tab on nested schemas
   *
   * @returns {Object} schema satisfying JSON-schema-faker.
   */
  resolveTypes: function (schema, types, stack = 0) {
    stack++;
    if (stack > 20) {
      return { value: '<Error: Too many levels of nesting to fake this schema>' };
    }

    // items for type array in raml is only string containing name of type
    if (_.isString(schema) && types[schema]) {
      return this.resolveTypes(types[schema], types, stack);
    }

    // `type: !include fragment` (or any inline declaration) parses to an object, not a type-name array
    if (_.isPlainObject(schema) && _.isPlainObject(schema.type)) {
      return this.resolveTypes(_.assign({}, schema.type, _.omit(schema, 'type')), types, stack);
    }

    schema = _.omit(schema, propertiesToOmit);
    schema.type = this.resolveTypesArray(schema.type);

    // A JSON Schema type (inline or `!include`d .json) arrives as the raw schema text
    if (schema.type.length === 1 && _.startsWith(_.trim(schema.type[0]), '{')) {
      try {
        return adaptJsonSchemaForFaker(_.omit(JSON.parse(schema.type[0]), ['$schema', 'id', '$id']));
      }
      catch (e) { /* not JSON; fall through and treat it as a type name */ }
    }

    if (schema.type.length > 1) {
      return this.resolveUnion(schema, types, stack);
    }

    if (types[schema.type[0]]) {
      return this.resolveTypes(types[schema.type[0]], types, stack);
    }

    if (schema.type[0] === 'object' || schema.hasOwnProperty('properties')) {
      let tempSchema;

      // go through all properties
      if (schema.hasOwnProperty('properties')) {
        // shallow cloning schema object except properties object
        tempSchema = _.omit(schema, 'properties');
        tempSchema.properties = {};
        _.forEach(schema.properties, (property, key) => {
          tempSchema.properties[key] = this.resolveTypes(property, types, stack);
        });
        tempSchema.type = 'object';

        return tempSchema;
      }

      schema.type = 'string';
      schema.default = '<object>';
    }
    else if (schema.type[0] === 'array' && schema.items) {
      let tempSchema;

      // This is needed because the schemaFaker doesn't respect options.maxItems/minItems
      schema.maxItems = 2;
      schema.minItems = 2;

      tempSchema = _.omit(schema, 'items');
      tempSchema.items = this.resolveTypes(schema.items, types, stack);
      tempSchema.type = 'array';

      return tempSchema;
    }
    else if (!schema.default) {
      if (schema.hasOwnProperty('type')) {
        if (_.isString(scalarTypes[schema.type[0]])) {
          schema.default = scalarTypes[schema.type[0]];
        }
        else if (_.isArray(scalarTypes[schema.type[0]])) {
          schema.default = _.includes(scalarTypes[schema.type[0]], schema.format) ?
            '<' + schema.format + '>' :
            '<' + schema.type[0] + '>';
        }
        else {
          // Resolve it to same as given input instead Invalid type
          schema.default = schema.type[0];
        }
        schema.type = schema.type[0];
      }
      else if (schema.enum && schema.enum.length > 0) {
        return {
          type: (typeof (schema.enum[0])),
          value: schema.enum[0]
        };
      }
      else {
        return {
          type: 'string',
          default: '<Invalid Type>'
        };
      }
      if (!schema.type) {
        schema.type = 'string';
      }
      delete schema.format;
    }

    return schema;
  }
};
