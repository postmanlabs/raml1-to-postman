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
  // Enough to show a recursive type's shape (e.g. a Node with child Nodes) without bloating the body
  MAX_RECURSION = 2;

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
   * @param {Array} ancestors - names of the types currently being expanded
   *
   * @returns {Object} Resolved object containig properties of types present in union
   */
  resolveUnion: function (schema, types, stack = 0, ancestors = []) {
    // generate one object for each type
    let allTypes = schema.type.map((type) => {
        if (types[type]) {
          return this.resolveNamedType(type, types, stack, ancestors);
        }

        return this.resolveTypes(type, types, stack, ancestors);
      }).filter((schema) => {
        return schema && schema.type === 'object';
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
   * Resolves a type declared by name, stopping once it recurses too deeply.
   *
   * @param {String} name - name of a type defined in the RAML spec
   * @param {Array} types - Defined types in RAML spec.
   * @param {Integer} stack - counter which keeps a tab on nested schemas
   * @param {Array} ancestors - names of the types currently being expanded
   *
   * @returns {Object|null} resolved schema, or null when expanding it again would recurse too deeply
   */
  resolveNamedType: function (name, types, stack, ancestors) {
    if (_.filter(ancestors, (ancestor) => { return ancestor === name; }).length >= MAX_RECURSION) {
      return null;
    }

    return this.resolveTypes(types[name], types, stack, ancestors.concat(name));
  },

  /**
   * Resolves references to types for a given schema.
   * @param {Object} schema RAML schema to resolve types.
   * @param {Array} types Defined types in RAML spec.
   * @param {Integer} stack counter which keeps a tab on nested schemas
   * @param {Array} ancestors names of the types currently being expanded
   *
   * @returns {Object|null} schema satisfying JSON-schema-faker, or null when nesting must stop here.
   */
  resolveTypes: function (schema, types, stack = 0, ancestors = []) {
    stack++;
    // Callers drop a null schema, so the body ends cleanly instead of carrying error text
    if (stack > 20) {
      return null;
    }

    // items for type array in raml is only string containing name of type
    if (_.isString(schema) && types[schema]) {
      return this.resolveNamedType(schema, types, stack, ancestors);
    }

    // `type: !include fragment` (or any inline declaration) parses to an object, not a type-name array
    if (_.isPlainObject(schema) && _.isPlainObject(schema.type)) {
      return this.resolveTypes(_.assign({}, schema.type, _.omit(schema, 'type')), types, stack, ancestors);
    }

    schema = _.omit(schema, propertiesToOmit);
    schema.type = this.resolveTypesArray(schema.type);

    // A JSON Schema type (inline or `!include`d .json) arrives as the raw schema text
    if (schema.type.length === 1 && _.startsWith(_.trim(schema.type[0]), '{')) {
      try {
        return _.omit(JSON.parse(schema.type[0]), ['$schema', 'id', '$id']);
      }
      catch (e) { /* not JSON; fall through and treat it as a type name */ }
    }

    if (schema.type.length > 1) {
      return this.resolveUnion(schema, types, stack, ancestors);
    }

    if (types[schema.type[0]]) {
      return this.resolveNamedType(schema.type[0], types, stack, ancestors);
    }

    if (schema.type[0] === 'object' || schema.hasOwnProperty('properties')) {
      let tempSchema;

      // go through all properties
      if (schema.hasOwnProperty('properties')) {
        // shallow cloning schema object except properties object
        tempSchema = _.omit(schema, 'properties');
        tempSchema.properties = {};
        _.forEach(schema.properties, (property, key) => {
          const resolvedProperty = this.resolveTypes(property, types, stack, ancestors);

          resolvedProperty && (tempSchema.properties[key] = resolvedProperty);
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
      tempSchema.items = this.resolveTypes(schema.items, types, stack, ancestors);
      tempSchema.type = 'array';

      // Items that would recurse too deeply become an empty array
      if (!tempSchema.items) {
        tempSchema.items = {};
        tempSchema.maxItems = 0;
        tempSchema.minItems = 0;
      }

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
